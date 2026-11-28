import { parseDocument } from "htmlparser2";
import { selectAll } from "css-select";
import { patchTableElementHtml } from "./tablePatch.js";

const allowedStyleProperties = new Set([
  "background",
  "bottom",
  "box-sizing",
  "color",
  "display",
  "font-size",
  "font-style",
  "font-weight",
  "left",
  "letter-spacing",
  "line-height",
  "margin-bottom",
  "margin-left",
  "margin-right",
  "margin-top",
  "max-width",
  "overflow-wrap",
  "padding-bottom",
  "padding-left",
  "padding-right",
  "padding-top",
  "position",
  "right",
  "text-align",
  "text-decoration-line",
  "top",
  "width",
]);

const inlineTextStyleProperties = new Set([
  "color",
  "font-size",
  "font-style",
  "font-weight",
  "letter-spacing",
  "line-height",
  "text-decoration-line",
]);

const safeInlineHtmlTags = new Set([
  "span", "strong", "b", "em", "i", "u", "s", "small", "code", "kbd", "samp",
  "var", "mark", "sub", "sup", "time", "abbr", "cite", "q",
]);

const unsafePreservedHtmlTags = new Set([
  "script", "style", "template", "noscript", "iframe", "object", "embed", "svg", "canvas",
]);

function isElementNode(node) {
  return node?.type === "tag" || node?.type === "script" || node?.type === "style";
}

function walkElements(nodes, visit) {
  for (const node of nodes || []) {
    if (isElementNode(node)) {
      if (visit(node) === true) return node;
      const found = walkElements(node.children, visit);
      if (found) return found;
    }
  }
  return null;
}

function findById(document, id) {
  return walkElements(document.children, (node) => node.attribs?.id === id);
}

function normalizeText(value) {
  return String(value || "")
    .replace(/\u00a0/g, " ")
    .replace(/\s+/g, " ")
    .trim();
}

function nodeTextContent(node) {
  if (node?.type === "text") return node.data || "";
  return (node?.children || []).map(nodeTextContent).join("");
}

function elementChildren(node) {
  return (node?.children || []).filter(isElementNode);
}

function findByDomPath(document, domPath) {
  if (!Array.isArray(domPath) || domPath.some((index) => !Number.isInteger(index) || index < 0)) {
    return null;
  }
  const body = walkElements(document.children, (node) => node.name === "body");
  if (!body) return null;

  let current = body;
  for (const index of domPath) {
    current = elementChildren(current)[index];
    if (!current) return null;
  }
  return current;
}

function matchesFingerprint(node, target) {
  if (typeof target.originalText !== "string") return true;
  return normalizeText(nodeTextContent(node)) === normalizeText(target.originalText);
}

function findTargetElement(document, target = {}) {
  const candidates = [];
  // selectorIndex and domPath disambiguate invalid HTML containing duplicate ids;
  // plain id lookup is retained only as the final compatibility fallback.
  if (target.selector) {
    try {
      const matches = selectAll(target.selector, document.children);
      candidates.push(matches[target.selectorIndex ?? 0] ?? null);
    } catch {
      candidates.push(null);
    }
  }

  candidates.push(findByDomPath(document, target.domPath));
  if (target.id) candidates.push(findById(document, target.id));
  const directMatch = candidates.find((node) => node && matchesFingerprint(node, target));
  if (directMatch) return directMatch;

  // 浏览器可能补全 body/tbody 等源码中不存在的包装节点，导致 selector 和
  // domPath 都失效。只有“标签 + 文本指纹”在源码中唯一时才允许回退。
  if (!/^[a-z][a-z0-9-]*$/i.test(target.tagName || "") || typeof target.originalText !== "string") {
    return null;
  }
  const fingerprintMatches = selectAll(target.tagName, document.children).filter((node) =>
    matchesFingerprint(node, target),
  );
  return fingerprintMatches.length === 1 ? fingerprintMatches[0] : null;
}

function escapeText(value) {
  return String(value)
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;");
}

function escapeAttribute(value) {
  return String(value)
    .replace(/&/g, "&amp;")
    .replace(/"/g, "&quot;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;");
}

function isSafeColorValue(normalized) {
  return /^#[0-9a-f]{3,8}$/i.test(normalized)
    || /^rgba?\(\s*[\d.]+\s*,\s*[\d.]+\s*,\s*[\d.]+(?:\s*,\s*[\d.]+)?\s*\)$/i.test(normalized);
}

// 宿主工具栏驱动的元素级样式（背景、外边距、内边距、文字对齐）。这些属性写入时按值校验，
// 拒绝 url()、分号拼接等任意 CSS；其余历史属性保持原有的仅校验属性名的行为。
const boxLength = /^(?:0|\d+(?:\.\d+)?(?:px|em|rem|%))$/;
const signedBoxLength = /^(?:0|-?\d+(?:\.\d+)?(?:px|em|rem|%))$/;
const textAlignValue = /^(?:left|right|center|justify|start|end)$/;
const positionValue = /^(?:static|relative|absolute|inherit)$/;
// Offsets also come from drag moves, which write JS numbers (a tiny value can print as 1e-7).
const offsetLength = /^(?:0|-?\d+(?:\.\d+)?(?:e-?\d+)?(?:px|em|rem|%))$/;

function isSafeElementStyleValue(property, value) {
  const normalized = String(value ?? "").trim().toLowerCase();
  if (property === "text-align") return textAlignValue.test(normalized);
  if (property === "position") return positionValue.test(normalized);
  if (property === "left" || property === "top" || property === "right" || property === "bottom") {
    return normalized === "auto" || offsetLength.test(normalized);
  }
  if (property === "background") {
    return normalized === "none" || normalized === "transparent" || isSafeColorValue(normalized);
  }
  if (property.startsWith("margin-")) {
    return normalized === "auto" || signedBoxLength.test(normalized);
  }
  if (property.startsWith("padding-")) return boxLength.test(normalized);
  return true;
}

function isSafeInlineStyleValue(property, value) {
  const normalized = String(value || "").trim().toLowerCase();
  if (property === "color") return isSafeColorValue(normalized);
  if (property === "font-size") return /^\d+(?:\.\d+)?px$/.test(normalized);
  if (property === "font-style") return /^(normal|italic)$/.test(normalized);
  if (property === "font-weight") return /^(normal|bold|[1-9]00)$/.test(normalized);
  if (property === "letter-spacing") return /^-?\d+(?:\.\d+)?px$/.test(normalized);
  if (property === "line-height") return /^\d+(?:\.\d+)?$/.test(normalized);
  if (property === "text-decoration-line") {
    return /^(none|underline|line-through|underline line-through|line-through underline)$/.test(normalized);
  }
  return false;
}

function isSafeInlineAttribute(name) {
  const normalized = String(name || "").toLowerCase();
  return ["class", "title", "lang", "dir", "role", "data-local-text-key"].includes(normalized)
    || normalized.startsWith("aria-");
}

// 字符级样式允许受控语义内联标签和白名单 style。解析后重新序列化，
// script、事件属性、URL 属性以及未知标签仍会拒绝整个 patch。
function sanitizeInlineHtml(value) {
  const fragment = parseDocument(String(value || ""), { decodeEntities: true });

  function sanitizeNodes(nodes) {
    let html = "";
    for (const node of nodes || []) {
      if (node.type === "text") {
        html += escapeText(node.data || "");
        continue;
      }
      if (!isElementNode(node) || !safeInlineHtmlTags.has(node.name)) return null;
      const attributes = Object.keys(node.attribs || {});
      if (attributes.some((name) => name.toLowerCase() !== "style" && !isSafeInlineAttribute(name))) {
        return null;
      }
      const declarations = parseStyle(node.attribs?.style || "");
      const safeDeclarations = [];
      for (const declaration of declarations) {
        const property = declaration.property.toLowerCase();
        if (!inlineTextStyleProperties.has(property)
          || !isSafeInlineStyleValue(property, declaration.value)) return null;
        safeDeclarations.push(`${property}: ${declaration.value}`);
      }
      const children = sanitizeNodes(node.children);
      if (children == null) return null;
      const safeAttributes = attributes
        .filter((name) => name.toLowerCase() !== "style")
        .map((name) => ` ${name}="${escapeAttribute(node.attribs[name])}"`)
        .join("");
      const styleAttribute = safeDeclarations.length === 0
        ? ""
        : ` style="${escapeAttribute(safeDeclarations.join("; "))}"`;
      html += `<${node.name}${safeAttributes}${styleAttribute}>${children}</${node.name}>`;
    }
    return html;
  }

  return sanitizeNodes(fragment.children);
}

function isEditorTextSpan(node) {
  return node?.name === "span" && typeof node.attribs?.["data-local-text-key"] === "string";
}

function validateEditorTextSpan(node) {
  const attributes = Object.keys(node.attribs || {});
  if (attributes.some((name) => !["style", "data-local-text-key"].includes(name.toLowerCase()))) {
    return false;
  }
  for (const declaration of parseStyle(node.attribs?.style || "")) {
    const property = declaration.property.toLowerCase();
    if (!inlineTextStyleProperties.has(property)
      || !isSafeInlineStyleValue(property, declaration.value)) return false;
  }
  return true;
}

function structureTokens(nodes) {
  const tokens = [];

  function pushText() {
    if (tokens[tokens.length - 1] !== "#text") tokens.push("#text");
  }

  function visit(node) {
    if (node.type === "text") {
      pushText();
      return true;
    }
    if (node.type === "comment") {
      tokens.push(`#comment:${node.data || ""}`);
      return true;
    }
    if (!isElementNode(node) || unsafePreservedHtmlTags.has(node.name)) return false;
    if (isEditorTextSpan(node)) {
      if (!validateEditorTextSpan(node)) return false;
      return (node.children || []).every(visit);
    }
    const attributes = Object.entries(node.attribs || {})
      .map(([name, attributeValue]) => [name.toLowerCase(), attributeValue])
      .sort(([left], [right]) => left.localeCompare(right));
    tokens.push(`<${node.name}:${JSON.stringify(attributes)}>`);
    if (!(node.children || []).every(visit)) return false;
    tokens.push(`</${node.name}>`);
    return true;
  }

  return (nodes || []).every(visit) ? tokens : null;
}

// 对任意作者 HTML，只允许保留原有标签/属性并新增受控文字 span。把编辑器
// span 视作透明节点后，结构 token 必须与源码完全一致，链接和自定义元素不会丢失。
function preserveStructuredInlineHtml(sourceNode, value) {
  const proposed = parseDocument(String(value || ""), { decodeEntities: true });
  const sourceTokens = structureTokens(sourceNode.children);
  const proposedTokens = structureTokens(proposed.children);
  if (!sourceTokens || !proposedTokens
    || JSON.stringify(sourceTokens) !== JSON.stringify(proposedTokens)) return null;
  return String(value || "");
}

function parseStyle(styleText) {
  const declarations = [];
  for (const rawPart of String(styleText || "").split(";")) {
    const part = rawPart.trim();
    if (!part) continue;
    const colonIndex = part.indexOf(":");
    if (colonIndex < 0) continue;
    const property = part.slice(0, colonIndex).trim();
    const value = part.slice(colonIndex + 1).trim();
    if (!property) continue;
    declarations.push({ property, value });
  }
  return declarations;
}

function patchStyleText(styleText, property, value) {
  const normalizedProperty = String(property || "").trim().toLowerCase();
  if (!allowedStyleProperties.has(normalizedProperty)) return null;
  if (value != null && value !== "" && !isSafeElementStyleValue(normalizedProperty, value)) {
    return null;
  }

  const declarations = parseStyle(styleText);
  const existing = declarations.find(
    (declaration) => declaration.property.toLowerCase() === normalizedProperty,
  );

  if (value == null || value === "") {
    const next = declarations.filter(
      (declaration) => declaration.property.toLowerCase() !== normalizedProperty,
    );
    return next.map((declaration) => `${declaration.property}: ${declaration.value}`).join("; ");
  }

  if (existing) {
    existing.value = String(value);
  } else {
    declarations.push({ property: normalizedProperty, value: String(value) });
  }
  return declarations.map((declaration) => `${declaration.property}: ${declaration.value}`).join("; ");
}

function findOpenTagEnd(html) {
  let quote = null;
  for (let index = 0; index < html.length; index += 1) {
    const character = html[index];
    if (quote) {
      if (character === quote) quote = null;
      continue;
    }
    if (character === '"' || character === "'") {
      quote = character;
      continue;
    }
    if (character === ">") return index;
  }
  return -1;
}

function readStyleFromOpeningTag(openingTag) {
  const match = openingTag.match(/\sstyle\s*=\s*("[^"]*"|'[^']*'|[^\s>]+)/i);
  if (!match) return "";
  const raw = match[1];
  if ((raw.startsWith('"') && raw.endsWith('"')) || (raw.startsWith("'") && raw.endsWith("'"))) {
    return raw.slice(1, -1);
  }
  return raw;
}

function patchOpeningTagStyle(elementHtml, property, value) {
  const openEnd = findOpenTagEnd(elementHtml);
  if (openEnd < 0) return null;

  const openingTag = elementHtml.slice(0, openEnd + 1);
  const rest = elementHtml.slice(openEnd + 1);
  const currentStyle = readStyleFromOpeningTag(openingTag);
  const nextStyle = patchStyleText(currentStyle, property, value);
  if (nextStyle == null) return null;

  const styleAttrPattern = /\sstyle\s*=\s*(?:"[^"]*"|'[^']*'|[^\s>]+)/i;
  const escapedStyle = escapeAttribute(nextStyle);

  if (styleAttrPattern.test(openingTag)) {
    const nextOpeningTag = nextStyle
      ? openingTag.replace(styleAttrPattern, ` style="${escapedStyle}"`)
      : openingTag.replace(styleAttrPattern, "");
    return `${nextOpeningTag}${rest}`;
  }

  if (!nextStyle) return elementHtml;

  const insertAt = openingTag.endsWith("/>") ? openingTag.length - 2 : openingTag.length - 1;
  const nextOpeningTag = `${openingTag.slice(0, insertAt)} style="${escapedStyle}"${openingTag.slice(insertAt)}`;
  return `${nextOpeningTag}${rest}`;
}

function patchOpeningTagId(elementHtml, id) {
  const normalizedId = String(id || "").trim();
  const openEnd = findOpenTagEnd(elementHtml);
  if (!normalizedId || openEnd < 0) return null;

  const openingTag = elementHtml.slice(0, openEnd + 1);
  const rest = elementHtml.slice(openEnd + 1);
  const idAttrPattern = /\sid\s*=\s*(?:"[^"]*"|'[^']*'|[^\s>]+)/i;
  const idAttribute = ` id="${escapeAttribute(normalizedId)}"`;

  if (idAttrPattern.test(openingTag)) {
    return `${openingTag.replace(idAttrPattern, idAttribute)}${rest}`;
  }

  const insertAt = openingTag.endsWith("/>") ? openingTag.length - 2 : openingTag.length - 1;
  return `${openingTag.slice(0, insertAt)}${idAttribute}${openingTag.slice(insertAt)}${rest}`;
}

// Host-driven attribute edits (for example replacing an image). Only an allowlist of
// attributes on specific tags is writable, and values are checked: `src` must be an https
// URL or a same-origin absolute path (never javascript:, data:, or protocol-relative).
const editableAttributesByTag = {
  img: new Set(["src", "alt"]),
};
// `class` and `id` can be edited on any element. An empty value removes the attribute.
const removableGlobalAttributes = new Set(["class", "id"]);
const maxAttributeValueLength = 2048;
const classTokenPattern = /^[A-Za-z_][A-Za-z0-9_-]*$/;
const idPattern = /^[A-Za-z][A-Za-z0-9_-]*$/;

function normalizeClassValue(text) {
  return text.trim().split(/\s+/).filter(Boolean).join(" ");
}

function isSafeElementAttributeValue(name, value) {
  const text = String(value ?? "");
  if (/[\u0000-\u001f\u007f]/.test(text) || text.length > maxAttributeValueLength) return false;
  if (name === "alt") return true;
  if (name === "class") {
    const normalized = normalizeClassValue(text);
    return normalized === "" || normalized.split(" ").every((token) => classTokenPattern.test(token));
  }
  if (name === "id") {
    const trimmed = text.trim();
    return trimmed === "" || (trimmed.length <= 128 && idPattern.test(trimmed));
  }
  if (name === "src") {
    const trimmed = text.trim();
    if (trimmed.length === 0 || /\s/.test(trimmed)) return false;
    if (trimmed.startsWith("/")) return !trimmed.startsWith("//") && !trimmed.includes("\\");
    try {
      return new URL(trimmed).protocol === "https:";
    } catch {
      return false;
    }
  }
  return false;
}

// Finds `name` among the attributes of an opening tag by scanning it, so text that looks
// like an attribute inside another attribute's quoted value is never matched.
function findAttributeRange(openingTag, name) {
  const wanted = name.toLowerCase();
  let index = 1;
  while (index < openingTag.length && !/[\s/>]/.test(openingTag[index])) index += 1;

  while (index < openingTag.length) {
    while (index < openingTag.length && /[\s/]/.test(openingTag[index])) index += 1;
    if (index >= openingTag.length || openingTag[index] === ">") return null;

    const start = index;
    while (index < openingTag.length && !/[\s=/>]/.test(openingTag[index])) index += 1;
    const attributeName = openingTag.slice(start, index).toLowerCase();

    let lookahead = index;
    while (lookahead < openingTag.length && /\s/.test(openingTag[lookahead])) lookahead += 1;
    if (openingTag[lookahead] === "=") {
      index = lookahead + 1;
      while (index < openingTag.length && /\s/.test(openingTag[index])) index += 1;
      const quote = openingTag[index];
      if (quote === '"' || quote === "'") {
        const close = openingTag.indexOf(quote, index + 1);
        index = close < 0 ? openingTag.length : close + 1;
      } else {
        while (index < openingTag.length && !/[\s>]/.test(openingTag[index])) index += 1;
      }
    }

    if (attributeName === wanted) return { start, end: index };
  }
  return null;
}

function patchOpeningTagAttribute(elementHtml, node, name, value) {
  const attributeName = String(name || "").trim().toLowerCase();
  const isGlobal = removableGlobalAttributes.has(attributeName);
  if (!isGlobal && !editableAttributesByTag[node.name]?.has(attributeName)) return null;
  if (value == null || !isSafeElementAttributeValue(attributeName, value)) return null;

  const openEnd = findOpenTagEnd(elementHtml);
  if (openEnd < 0) return null;

  const openingTag = elementHtml.slice(0, openEnd + 1);
  const rest = elementHtml.slice(openEnd + 1);
  let normalizedValue = String(value);
  if (attributeName === "src" || attributeName === "id") normalizedValue = normalizedValue.trim();
  if (attributeName === "class") normalizedValue = normalizeClassValue(normalizedValue);
  const existing = findAttributeRange(openingTag, attributeName);

  if (isGlobal && normalizedValue === "") {
    if (!existing) return elementHtml;
    const before = openingTag.slice(0, existing.start).replace(/\s+$/, "");
    return `${before}${openingTag.slice(existing.end)}${rest}`;
  }

  const attribute = `${attributeName}="${escapeAttribute(normalizedValue)}"`;

  if (existing) {
    return `${openingTag.slice(0, existing.start)}${attribute}${openingTag.slice(existing.end)}${rest}`;
  }

  const insertAt = openingTag.endsWith("/>") ? openingTag.length - 2 : openingTag.length - 1;
  return `${openingTag.slice(0, insertAt).replace(/\s*$/, "")} ${attribute}${openingTag.slice(insertAt)}${rest}`;
}

function hasElementChildren(node) {
  return (node.children || []).some(isElementNode);
}

function findClosingTagStart(elementHtml, tagName) {
  const closeTagPattern = new RegExp(`</\\s*${tagName.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}\\s*>\\s*$`, "i");
  const match = elementHtml.match(closeTagPattern);
  return match?.index ?? -1;
}

function patchTextContent(elementHtml, node, value) {
  if (hasElementChildren(node)) return null;

  const openEnd = findOpenTagEnd(elementHtml);
  const closeStart = findClosingTagStart(elementHtml, node.name);
  if (openEnd < 0 || closeStart < 0 || closeStart < openEnd) return null;

  return `${elementHtml.slice(0, openEnd + 1)}${escapeText(value ?? "")}${elementHtml.slice(closeStart)}`;
}

function patchInnerHtml(elementHtml, node, value) {
  const safeHtml = sanitizeInlineHtml(value) ?? preserveStructuredInlineHtml(node, value);
  if (safeHtml == null) return null;
  const openEnd = findOpenTagEnd(elementHtml);
  const closeStart = findClosingTagStart(elementHtml, node.name);
  if (openEnd < 0 || closeStart < 0 || closeStart < openEnd) return null;
  return `${elementHtml.slice(0, openEnd + 1)}${safeHtml}${elementHtml.slice(closeStart)}`;
}

function resolveNodePath(root, nodePath) {
  if (!Array.isArray(nodePath) || nodePath.some((index) => !Number.isInteger(index) || index < 0)) {
    return null;
  }
  let current = root;
  for (const index of nodePath) {
    current = current?.children?.[index];
    if (!current) return null;
  }
  return current;
}

function patchTextNodes(elementHtml, root, operations) {
  const replacements = [];
  for (const operation of operations) {
    const textNode = resolveNodePath(root, operation.nodePath);
    if (textNode?.type !== "text" || !Number.isInteger(textNode.startIndex)
      || !Number.isInteger(textNode.endIndex)) return null;
    if (typeof operation.originalValue === "string" && textNode.data !== operation.originalValue) {
      return null;
    }
    const start = textNode.startIndex - root.startIndex;
    const end = textNode.endIndex - root.startIndex + 1;
    if (start < 0 || end < start || end > elementHtml.length) return null;
    replacements.push({ start, end, value: escapeText(operation.value ?? "") });
  }

  replacements.sort((left, right) => right.start - left.start);
  let next = elementHtml;
  let previousStart = elementHtml.length;
  for (const replacement of replacements) {
    if (replacement.end > previousStart) return null;
    next = `${next.slice(0, replacement.start)}${replacement.value}${next.slice(replacement.end)}`;
    previousStart = replacement.start;
  }
  return next;
}

function patchElementHtml(elementHtml, node, operations) {
  const textNodeOperations = operations.filter((operation) => operation.type === "text-node-content");
  if (textNodeOperations.length > 0
    && operations.some((operation) => ["text-content", "inner-html", "duplicate-element", "delete-element"]
      .includes(operation.type))) return null;
  let next = textNodeOperations.length > 0
    ? patchTextNodes(elementHtml, node, textNodeOperations)
    : elementHtml;
  if (next == null) return null;

  for (const [index, operation] of operations.entries()) {
    if (operation.type === "text-node-content") continue;
    if (operation.type === "text-content") {
      const patched = patchTextContent(next, node, operation.value);
      if (patched == null) return null;
      next = patched;
      continue;
    }

    if (operation.type === "inline-style") {
      const patched = patchOpeningTagStyle(next, operation.property, operation.value);
      if (patched == null) return null;
      next = patched;
      continue;
    }

    if (operation.type === "set-attribute") {
      const patched = patchOpeningTagAttribute(next, node, operation.name, operation.value);
      if (patched == null) return null;
      next = patched;
      continue;
    }

    if (operation.type === "inner-html") {
      const patched = patchInnerHtml(next, node, operation.value);
      if (patched == null) return null;
      next = patched;
      continue;
    }

    if (String(operation.type || "").startsWith("table-")
      && operations.length === 1
      && node.name === "table") {
      return patchTableElementHtml(next, node, operation);
    }

    // Structural operations replace the resolved source range and therefore
    // must be the final operation in one patch request.
    if (operation.type === "duplicate-element" && index === operations.length - 1) {
      const clone = patchOpeningTagId(next, operation.newId);
      return clone == null ? null : `${next}${clone}`;
    }

    if (operation.type === "delete-element" && index === operations.length - 1) {
      return "";
    }

    return null;
  }

  return next;
}

export function patchElementInHtml(source, target, operations = []) {
  const document = parseDocument(source, {
    // 浏览器 textContent 会解码 &amp; 等实体；这里同步解码，指纹才能一致。
    // htmlparser2 仍保留基于原始 source 的 startIndex/endIndex。
    decodeEntities: true,
    withStartIndices: true,
    withEndIndices: true,
  });
  const element = findTargetElement(document, target);
  if (!element || !Number.isInteger(element.startIndex) || !Number.isInteger(element.endIndex)) {
    return { html: source, matched: false, changed: false };
  }

  const duplicate = operations.find((operation) => operation.type === "duplicate-element");
  if (duplicate && findById(document, String(duplicate.newId || "").trim())) {
    return { html: source, matched: false, changed: false };
  }

  const originalElementHtml = source.slice(element.startIndex, element.endIndex + 1);
  const nextElementHtml = patchElementHtml(originalElementHtml, element, operations);
  if (nextElementHtml == null) {
    return { html: source, matched: false, changed: false };
  }

  const html =
    source.slice(0, element.startIndex) + nextElementHtml + source.slice(element.endIndex + 1);
  return {
    html,
    matched: true,
    changed: html !== source,
  };
}

// Apply a complete pending queue before writing anything to disk. A failed
// operation returns the original source so callers can keep Save atomic.
export function patchElementsInHtml(source, patches = []) {
  let html = source;
  let changed = false;

  for (const [index, patch] of patches.entries()) {
    if (!patch?.target || !Array.isArray(patch.operations)) {
      return { html: source, matched: false, changed: false, failedIndex: index };
    }
    const result = patchElementInHtml(html, patch.target, patch.operations);
    if (!result.matched) {
      return { html: source, matched: false, changed: false, failedIndex: index };
    }
    html = result.html;
    changed = changed || result.changed;
  }

  return { html, matched: true, changed };
}
