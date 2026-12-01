// A request or response body's shape, by kind. Apart from shape.ts, because an HTML outline is itself made of Shapes.
import { htmlOutline, looksLikeHtml, mergeOutlined, type HtmlNode } from "./html-outline";
import { mediaType, mergeShapes, parseJson, shapeOf, type Shape } from "./shape";

/** What a request or response body was, by kind; JSON and form bodies get a Shape, HTML an outline. */
export type BodyShape =
  | { kind: "json"; shape: Shape }
  | { kind: "form"; shape: Shape }
  | { kind: "html"; outline?: HtmlNode[]; truncated?: true }
  | { kind: "empty" | "text" | "multipart" | "binary" };

/** The same shape with every string format class dropped. */
function withoutFormats(shape: Shape): Shape {
  switch (shape.type) {
    case "string":
      return { type: "string" };
    case "array":
      return shape.items ? { type: "array", items: withoutFormats(shape.items) } : shape;
    case "record":
      return shape.values ? { type: "record", values: withoutFormats(shape.values) } : shape;
    case "object":
      return { ...shape, fields: Object.fromEntries(Object.entries(shape.fields).map(([k, v]) => [k, withoutFormats(v)])) };
    case "union":
      return { type: "union", anyOf: shape.anyOf.map(withoutFormats) };
    default:
      return shape;
  }
}

/**
 * `parsed`: parseJson() of the same body, when the caller already ran it.
 */
export function bodyShape(
  body: Buffer | string | null | undefined,
  contentType?: string | null,
  parsed?: ReturnType<typeof parseJson>,
): BodyShape {
  if (body === null || body === undefined || body.length === 0) return { kind: "empty" };
  const type = mediaType(contentType) ?? "";
  if (type.startsWith("multipart/")) return { kind: "multipart" };
  const text = typeof body === "string" ? body : body.toString("utf8");
  if (type === "application/x-www-form-urlencoded") {
    // Form bodies are sign-in forms as often as not: no format class (a numeric PIN stays a plain string).
    return { kind: "form", shape: withoutFormats(shapeOf(Object.fromEntries(new URLSearchParams(text)))) };
  }
  const looksJson = type.includes("json") || /^\s*[[{]/.test(text);
  if (looksJson) {
    const json = parsed ?? parseJson(text);
    if (json.ok) return { kind: "json", shape: shapeOf(json.value) };
  }
  if (type.includes("html") || ((type === "" || type === "text/plain") && looksLikeHtml(text))) {
    const { outline, truncated } = htmlOutline(text);
    return { kind: "html", ...(outline.length ? { outline } : {}), ...(truncated ? { truncated } : {}) };
  }
  if (type.startsWith("text/") || type.includes("xml") || type.includes("javascript")) return { kind: "text" };
  if (typeof body !== "string" && body.subarray(0, 4000).includes(0)) return { kind: "binary" };
  return type === "" ? { kind: "text" } : { kind: "binary" };
}

export function mergeBodies(a: BodyShape, b: BodyShape): BodyShape {
  if ((a.kind === "json" || a.kind === "form") && a.kind === b.kind) {
    return { kind: a.kind, shape: mergeShapes(a.shape, (b as typeof a).shape) };
  }
  if (a.kind === "html" && b.kind === "html") return { kind: "html", ...mergeOutlined(a, b) };
  if (a.kind === "empty") return b;
  return a;
}
