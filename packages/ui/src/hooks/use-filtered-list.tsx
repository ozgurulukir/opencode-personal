import fuzzysort from "fuzzysort"
import { entries, flatMap, groupBy, map, pipe } from "remeda"
import { createEffect, createMemo, createResource, on } from "solid-js"
import { createStore } from "solid-js/store"
import { createList } from "solid-list"

type Prepared = ReturnType<typeof fuzzysort.prepare>
type PreparedObject<T> = { obj: T; fields: Record<string, Prepared> }
type PreparedCacheEntry<T> =
  { mode: "strings"; targets: Prepared[] } | { mode: "objects"; keys: string[]; targets: PreparedObject<T>[] }

// ⚡ Bolt Optimization: cache prepared targets per items array identity so each keystroke only runs fuzzysort.go.
// fuzzysort mutates _score/_indexes on prepared targets in place; results are consumed synchronously below.
// Callers must pass a fresh `all` array when item contents change: cache entries are keyed by array identity
// plus shallow `filterKeys`, so mutating an array in place reuses stale prepared targets.
const preparedCache = new WeakMap<object, { keys: string[] | undefined; entry: PreparedCacheEntry<unknown> }>()

function sameKeys(a: string[] | undefined, b: string[] | undefined) {
  if (a === b) return true
  if (!a || !b || a.length !== b.length) return false
  for (let i = 0; i < a.length; i++) {
    if (a[i] !== b[i]) return false
  }
  return true
}

function readKey(obj: unknown, key: string): unknown {
  if (obj === null || (typeof obj !== "object" && typeof obj !== "function")) return undefined
  if (!key.includes(".")) return Reflect.get(obj, key)
  const direct = Reflect.get(obj, key)
  if (direct !== undefined) return direct
  let current: unknown = obj
  for (const part of key.split(".")) {
    if (current === null || (typeof current !== "object" && typeof current !== "function")) return undefined
    current = Reflect.get(current, part)
  }
  return current
}

function preparedFor<T>(all: T[], filterKeys: string[] | undefined): PreparedCacheEntry<T> {
  const cached = preparedCache.get(all)
  const cachedKeys = cached?.entry.mode === "objects" ? cached.entry.keys : undefined
  if (cached && sameKeys(cachedKeys, filterKeys)) return cached.entry as PreparedCacheEntry<T>

  const entry: PreparedCacheEntry<T> =
    !filterKeys && Array.isArray(all) && all.every((e) => typeof e === "string")
      ? { mode: "strings", targets: (all as string[]).map((x) => fuzzysort.prepare(x)) }
      : {
          mode: "objects",
          keys: filterKeys ?? [],
          targets: all.map((obj) => {
            const fields: Record<string, Prepared> = {}
            for (const key of filterKeys ?? []) {
              const raw = readKey(obj, key)
              fields[key] = fuzzysort.prepare(
                typeof raw === "string" ? raw : typeof raw === "number" ? String(raw) : "",
              )
            }
            return { obj, fields }
          }),
        }

  preparedCache.set(all, { keys: filterKeys, entry })
  return entry
}

export interface FilteredListProps<T> {
  items: T[] | ((filter: string) => T[] | Promise<T[]>)
  key: (item: T) => string
  filterKeys?: string[]
  current?: T
  groupBy?: (x: T) => string
  sortBy?: (a: T, b: T) => number
  sortGroupsBy?: (a: { category: string; items: T[] }, b: { category: string; items: T[] }) => number
  onSelect?: (value: T | undefined, index: number) => void
  noInitialSelection?: boolean
}

export function useFilteredList<T>(props: FilteredListProps<T>) {
  const [store, setStore] = createStore<{ filter: string }>({ filter: "" })

  type Group = { category: string; items: [T, ...T[]] }
  const empty: Group[] = []

  const [grouped, { refetch }] = createResource(
    () => ({
      filter: store.filter,
      items: typeof props.items === "function" ? props.items(store.filter) : props.items,
    }),
    async ({ filter, items }) => {
      const query = filter ?? ""
      const needle = query.toLowerCase()
      const all = (await Promise.resolve(items)) || []
      const result = pipe(
        all,
        (x) => {
          if (!needle) return x
          const prepared = preparedFor(x, props.filterKeys)
          if (prepared.mode === "strings") {
            return fuzzysort.go(needle, prepared.targets).map((r) => r.target) as T[]
          }
          const keys = prepared.keys.map((key) => (target: PreparedObject<T>) => target.fields[key])
          return fuzzysort.go(needle, prepared.targets, { keys }).map((r) => r.obj.obj)
        },
        groupBy((x) => (props.groupBy ? props.groupBy(x) : "")),
        entries(),
        map(([k, v]) => ({ category: k, items: props.sortBy ? v.sort(props.sortBy) : v })),
        (groups) => (props.sortGroupsBy ? groups.sort(props.sortGroupsBy) : groups),
      )
      return result
    },
    { initialValue: empty },
  )

  // ⚡ Bolt Optimization: Consolidate multiple related createMemo instances into one
  const computed = createMemo(() => {
    const list = grouped.latest || empty
    let count = 0
    for (let i = 0; i < list.length; i++) {
      count += list[i].items.length
    }

    const flatResult = new Array<T>(count)
    const keysResult = new Array<string>(count)

    let index = 0
    for (let i = 0; i < list.length; i++) {
      const items = list[i].items
      for (let j = 0; j < items.length; j++) {
        const item = items[j]
        flatResult[index] = item
        keysResult[index] = props.key(item)
        index++
      }
    }
    return { flat: flatResult, keys: keysResult }
  })

  const flat = () => computed().flat
  const keys = () => computed().keys

  function initialActive() {
    if (props.noInitialSelection) return ""
    if (props.current) return props.key(props.current)

    const items = flat()
    if (items.length === 0) return ""
    return props.key(items[0])
  }

  const list = createList({
    items: () => keys(),
    initialActive: initialActive(),
    loop: true,
  })

  const reset = () => {
    if (props.noInitialSelection) {
      list.setActive("")
      return
    }
    const all = flat()
    if (all.length === 0) return
    list.setActive(props.key(all[0]))
  }

  const onKeyDown = (event: KeyboardEvent) => {
    if (event.key === "Enter" && !event.isComposing) {
      event.preventDefault()
      const selectedIndex = flat().findIndex((x) => props.key(x) === list.active())
      const selected = flat()[selectedIndex]
      if (selected) props.onSelect?.(selected, selectedIndex)
    } else if (event.ctrlKey && !event.metaKey && !event.altKey && !event.shiftKey) {
      if (event.key === "n" || event.key === "p") {
        event.preventDefault()
        const navEvent = new KeyboardEvent("keydown", {
          key: event.key === "n" ? "ArrowDown" : "ArrowUp",
          bubbles: true,
        })
        list.onKeyDown(navEvent)
      }
    } else {
      // Skip list navigation for text editing shortcuts (e.g., Option+Arrow, Option+Backspace on macOS)
      if (event.altKey || event.metaKey) return
      list.onKeyDown(event)
    }
  }

  createEffect(
    on(grouped, () => {
      reset()
    }),
  )

  const onInput = (value: string) => {
    setStore("filter", value)
  }

  return {
    grouped,
    filter: () => store.filter,
    flat,
    reset,
    refetch,
    clear: () => setStore("filter", ""),
    onKeyDown,
    onInput,
    active: list.active,
    setActive: list.setActive,
  }
}
