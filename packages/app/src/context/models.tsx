import { createMemo } from "solid-js"
import { createStore } from "solid-js/store"
import { uniqueBy } from "remeda"
import { createSimpleContext } from "@opencode-ai/ui/context"
import { useProviders } from "@/hooks/use-providers"
import { Persist, persisted } from "@/utils/persist"

export type ModelKey = { providerID: string; modelID: string }

type Visibility = "show" | "hide"
type User = ModelKey & { visibility: Visibility; favorite?: boolean }
type Store = {
  user: User[]
  recent: ModelKey[]
  variant?: Record<string, string | undefined>
}

const RECENT_LIMIT = 5

function modelKey(model: ModelKey) {
  return `${model.providerID}:${model.modelID}`
}

export const { use: useModels, provider: ModelsProvider } = createSimpleContext({
  name: "Models",
  init: () => {
    const providers = useProviders()

    const [store, setStore, _, ready] = persisted(
      Persist.global("model", ["model.v1"]),
      createStore<Store>({
        user: [],
        recent: [],
        variant: {},
      }),
    )

    // ⚡ Bolt Optimization: Fuse connected-provider flattening, name normalization,
    // and O(1) lookup index into a single pass without intermediate arrays or double object spreads.
    const catalog = createMemo(() => {
      const connected = providers.connected()
      const items = [] as Array<
        (typeof connected)[number]["models"][string] & {
          provider: (typeof connected)[number]
          latest: boolean
        }
      >
      const byKey = new Map<string, (typeof items)[number]>()

      for (let i = 0; i < connected.length; i++) {
        const provider = connected[i]
        const models = provider.models
        for (const id in models) {
          if (!Object.prototype.hasOwnProperty.call(models, id)) continue
          const model = models[id]
          const latest = model.name.includes("(latest)")
          const entry = {
            ...model,
            provider,
            name: latest ? model.name.replace("(latest)", "").trim() : model.name.trim(),
            latest,
          }
          items.push(entry)
          byKey.set(`${provider.id}:${model.id}`, entry)
        }
      }

      return { items, byKey }
    })

    const visibility = createMemo(() => {
      // ⚡ Bolt Optimization: Index-based loop avoids iterator allocation in reactive memo.
      const map = new Map<string, Visibility>()
      const users = store.user
      for (let i = 0; i < users.length; i++) {
        const item = users[i]
        map.set(`${item.providerID}:${item.modelID}`, item.visibility)
      }
      return map
    })

    const list = () => catalog().items

    const find = (key: ModelKey) => catalog().byKey.get(`${key.providerID}:${key.modelID}`)

    function update(model: ModelKey, state: Visibility) {
      const index = store.user.findIndex((x) => x.modelID === model.modelID && x.providerID === model.providerID)
      if (index >= 0) {
        setStore("user", index, (current) => ({ ...current, visibility: state }))
        return
      }
      setStore("user", store.user.length, { ...model, visibility: state })
    }

    const visible = (model: ModelKey) => {
      const key = modelKey(model)
      const state = visibility().get(key)
      if (state === "hide") return false
      if (state === "show") return true
      return true
    }

    const setVisibility = (model: ModelKey, state: boolean) => {
      update(model, state ? "show" : "hide")
    }

    const push = (model: ModelKey) => {
      const uniq = uniqueBy([model, ...store.recent], (x) => `${x.providerID}:${x.modelID}`)
      if (uniq.length > RECENT_LIMIT) uniq.pop()
      setStore("recent", uniq)
    }

    const variantKey = (model: ModelKey) => `${model.providerID}/${model.modelID}`
    const getVariant = (model: ModelKey) => store.variant?.[variantKey(model)]

    const setVariant = (model: ModelKey, value: string | undefined) => {
      const key = variantKey(model)
      if (!store.variant) {
        setStore("variant", { [key]: value })
        return
      }
      setStore("variant", key, value)
    }

    return {
      ready,
      list,
      find,
      visible,
      setVisibility,
      recent: {
        list: createMemo(() => store.recent),
        push,
      },
      variant: {
        get: getVariant,
        set: setVariant,
      },
    }
  },
})
