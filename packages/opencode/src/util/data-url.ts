export function decodeDataUrl(url: string) {
  const idx = url.indexOf(",")
  if (idx === -1) return ""

  const head = url.slice(0, idx)
  const body = url.slice(idx + 1)
  if (head.includes(";base64")) return Buffer.from(body, "base64").toString("utf8")
  // A text data URL body carries percent-escapes, but a malformed one (a
  // trailing "%", "%zz") throws URIError and would abort the prompt turn with
  // an untyped defect. Degrade to the raw body instead.
  try {
    return decodeURIComponent(body)
  } catch {
    return body
  }
}
