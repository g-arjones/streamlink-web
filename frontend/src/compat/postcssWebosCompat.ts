import type { Declaration, Plugin, Root, Rule } from "postcss";

const SINGLE_LOGICAL_PROP_MAP: Readonly<Record<string, string>> = {
  "padding-inline-start": "padding-left",
  "padding-inline-end": "padding-right",
  "padding-block-start": "padding-top",
  "padding-block-end": "padding-bottom",
  "margin-inline-start": "margin-left",
  "margin-inline-end": "margin-right",
  "margin-block-start": "margin-top",
  "margin-block-end": "margin-bottom",
  "inset-inline-start": "left",
  "inset-inline-end": "right",
  "inset-block-start": "top",
  "inset-block-end": "bottom",
  "border-inline-start": "border-left",
  "border-inline-start-width": "border-left-width",
  "border-inline-start-style": "border-left-style",
  "border-inline-start-color": "border-left-color",
  "border-inline-end": "border-right",
  "border-inline-end-width": "border-right-width",
  "border-inline-end-style": "border-right-style",
  "border-inline-end-color": "border-right-color",
  "border-block-start": "border-top",
  "border-block-start-width": "border-top-width",
  "border-block-start-style": "border-top-style",
  "border-block-start-color": "border-top-color",
  "border-block-end": "border-bottom",
  "border-block-end-width": "border-bottom-width",
  "border-block-end-style": "border-bottom-style",
  "border-block-end-color": "border-bottom-color",
  "border-start-start-radius": "border-top-left-radius",
  "border-start-end-radius": "border-top-right-radius",
  "border-end-start-radius": "border-bottom-left-radius",
  "border-end-end-radius": "border-bottom-right-radius",
  "min-inline-size": "min-width",
  "max-inline-size": "max-width",
  "inline-size": "width",
  "min-block-size": "min-height",
  "max-block-size": "max-height",
  "block-size": "height",
};

const PAIR_LOGICAL_PROP_MAP: Readonly<Record<string, readonly [string, string]>> = {
  "padding-inline": ["padding-left", "padding-right"],
  "padding-block": ["padding-top", "padding-bottom"],
  "margin-inline": ["margin-left", "margin-right"],
  "margin-block": ["margin-top", "margin-bottom"],
  "inset-inline": ["left", "right"],
  "inset-block": ["top", "bottom"],
  "border-inline-width": ["border-left-width", "border-right-width"],
  "border-inline-color": ["border-left-color", "border-right-color"],
  "border-inline-style": ["border-left-style", "border-right-style"],
  "border-block-width": ["border-top-width", "border-bottom-width"],
  "border-block-color": ["border-top-color", "border-bottom-color"],
  "border-block-style": ["border-top-style", "border-bottom-style"],
};

const DUPLICATE_VALUE_LOGICAL_PROP_MAP: Readonly<Record<string, readonly [string, string]>> = {
  "border-inline": ["border-left", "border-right"],
  "border-block": ["border-top", "border-bottom"],
};

const TRANSITION_LOGICAL_NAMES: ReadonlyArray<readonly [RegExp, string]> = [
  [/\bpadding-inline-start\b/g, "padding-left"],
  [/\bpadding-inline-end\b/g, "padding-right"],
  [/\bpadding-block-start\b/g, "padding-top"],
  [/\bpadding-block-end\b/g, "padding-bottom"],
  [/\bmargin-inline-start\b/g, "margin-left"],
  [/\bmargin-inline-end\b/g, "margin-right"],
  [/\bmargin-block-start\b/g, "margin-top"],
  [/\bmargin-block-end\b/g, "margin-bottom"],
  [/\binset-inline-start\b/g, "left"],
  [/\binset-inline-end\b/g, "right"],
  [/\binset-block-start\b/g, "top"],
  [/\binset-block-end\b/g, "bottom"],
];

const DYNAMIC_VH_PATTERN = /(\d+(?:\.\d+)?|\.\d+)(?:d|s|l)vh\b/gi;

function findMatchingParen(input: string, openParenIdx: number): number {
  let depth = 0;
  let quote: string | null = null;
  for (let i = openParenIdx; i < input.length; i += 1) {
    const ch = input[i];
    if (quote !== null) {
      if (ch === "\\") {
        i += 1;
      } else if (ch === quote) {
        quote = null;
      }
      continue;
    }
    if (ch === "'" || ch === '"') {
      quote = ch;
    } else if (ch === "(") {
      depth += 1;
    } else if (ch === ")") {
      depth -= 1;
      if (depth === 0) {
        return i;
      }
    }
  }
  return -1;
}

function splitTopLevelCommas(input: string): string[] {
  const parts: string[] = [];
  let parenDepth = 0;
  let bracketDepth = 0;
  let quote: string | null = null;
  let start = 0;

  for (let i = 0; i < input.length; i += 1) {
    const ch = input[i];
    if (quote !== null) {
      if (ch === "\\") {
        i += 1;
      } else if (ch === quote) {
        quote = null;
      }
      continue;
    }
    if (ch === "'" || ch === '"') {
      quote = ch;
    } else if (ch === "(") {
      parenDepth += 1;
    } else if (ch === ")") {
      parenDepth = Math.max(0, parenDepth - 1);
    } else if (ch === "[") {
      bracketDepth += 1;
    } else if (ch === "]") {
      bracketDepth = Math.max(0, bracketDepth - 1);
    } else if (ch === "," && parenDepth === 0 && bracketDepth === 0) {
      const segment = input.slice(start, i).trim();
      if (segment) {
        parts.push(segment);
      }
      start = i + 1;
    }
  }

  const tail = input.slice(start).trim();
  if (tail) {
    parts.push(tail);
  }
  return parts;
}

function splitTopLevelWhitespace(input: string): string[] {
  const parts: string[] = [];
  let parenDepth = 0;
  let quote: string | null = null;
  let start = -1;

  for (let i = 0; i < input.length; i += 1) {
    const ch = input[i];
    if (quote !== null) {
      if (ch === "\\") {
        i += 1;
      } else if (ch === quote) {
        quote = null;
      }
      continue;
    }
    if (ch === "'" || ch === '"') {
      if (start === -1) {
        start = i;
      }
      quote = ch;
    } else if (ch === "(") {
      if (start === -1) {
        start = i;
      }
      parenDepth += 1;
    } else if (ch === ")") {
      parenDepth = Math.max(0, parenDepth - 1);
    } else if (/\s/.test(ch) && parenDepth === 0) {
      if (start !== -1) {
        parts.push(input.slice(start, i));
        start = -1;
      }
    } else if (start === -1) {
      start = i;
    }
  }

  if (start !== -1) {
    parts.push(input.slice(start));
  }
  return parts;
}

function findPseudoOutsideQuotes(selector: string, token: string, fromIndex = 0): number {
  let quote: string | null = null;
  let bracketDepth = 0;

  for (let i = fromIndex; i < selector.length; i += 1) {
    const ch = selector[i];
    if (quote !== null) {
      if (ch === "\\") {
        i += 1;
      } else if (ch === quote) {
        quote = null;
      }
      continue;
    }
    if (ch === "'" || ch === '"') {
      quote = ch;
    } else if (ch === "[") {
      bracketDepth += 1;
    } else if (ch === "]") {
      bracketDepth = Math.max(0, bracketDepth - 1);
    } else if (bracketDepth === 0 && selector.startsWith(token, i)) {
      return i;
    }
  }
  return -1;
}

function expandWhere(selector: string): string[] {
  const whereIdx = findPseudoOutsideQuotes(selector, ":where(");
  if (whereIdx === -1) {
    return [selector];
  }
  const openParenIdx = whereIdx + ":where".length;
  const closeParenIdx = findMatchingParen(selector, openParenIdx);
  if (closeParenIdx === -1) {
    return [selector];
  }

  const before = selector.slice(0, whereIdx);
  const inner = selector.slice(openParenIdx + 1, closeParenIdx);
  const after = selector.slice(closeParenIdx + 1);
  const branches = splitTopLevelCommas(inner);
  if (branches.length === 0) {
    return expandWhere(`${before}${after}`);
  }

  const expanded: string[] = [];
  for (const branch of branches) {
    expanded.push(...expandWhere(`${before}${branch}${after}`));
  }
  return expanded;
}

function expandMultiNot(selector: string): string {
  let current = selector;
  let searchFrom = 0;

  while (true) {
    const notIdx = findPseudoOutsideQuotes(current, ":not(", searchFrom);
    if (notIdx === -1) {
      return current;
    }
    const openParenIdx = notIdx + ":not".length;
    const closeParenIdx = findMatchingParen(current, openParenIdx);
    if (closeParenIdx === -1) {
      return current;
    }

    const inner = current.slice(openParenIdx + 1, closeParenIdx);
    const items = splitTopLevelCommas(inner);
    if (items.length <= 1) {
      searchFrom = closeParenIdx + 1;
      continue;
    }

    const replacement = items.map((item) => `:not(${expandMultiNot(item)})`).join("");
    current = `${current.slice(0, notIdx)}${replacement}${current.slice(closeParenIdx + 1)}`;
    searchFrom = notIdx + replacement.length;
  }
}

function isInsideKeyframes(rule: Rule): boolean {
  const parent = rule.parent;
  return Boolean(parent && parent.type === "atrule" && parent.name.endsWith("keyframes"));
}

function transformRuleSelectors(rule: Rule): void {
  if (isInsideKeyframes(rule)) {
    return;
  }

  const originalSelectors = splitTopLevelCommas(rule.selector);
  const expandedSelectors: string[] = [];
  for (const selector of originalSelectors) {
    for (const unwrapped of expandWhere(selector)) {
      expandedSelectors.push(expandMultiNot(unwrapped).trim());
    }
  }

  const safeSelectors: string[] = [];
  const isolatedSelectors: string[] = [];
  for (const selector of expandedSelectors) {
    if (selector.includes(":host") || selector.includes(":has(")) {
      isolatedSelectors.push(selector);
    } else {
      safeSelectors.push(selector);
    }
  }

  const groups: string[] = [];
  if (safeSelectors.length > 0) {
    groups.push(safeSelectors.join(", "));
  }
  for (const isolated of isolatedSelectors) {
    groups.push(isolated);
  }

  if (groups.length === 0) {
    return;
  }

  rule.selector = groups[0];
  let anchor: Rule = rule;
  for (let i = 1; i < groups.length; i += 1) {
    const clone = rule.clone({ selector: groups[i] });
    anchor.after(clone);
    anchor = clone;
  }
}

function transformDeclaration(decl: Declaration): void {
  const replacedVh = decl.value.replace(DYNAMIC_VH_PATTERN, "$1vh");
  if (replacedVh !== decl.value) {
    decl.value = replacedVh;
  }

  const prop = decl.prop.toLowerCase();

  if (prop === "transition" || prop === "transition-property") {
    let nextValue = decl.value;
    for (const [pattern, replacement] of TRANSITION_LOGICAL_NAMES) {
      nextValue = nextValue.replace(pattern, replacement);
    }
    decl.value = nextValue;
    return;
  }

  const singleTarget = SINGLE_LOGICAL_PROP_MAP[prop];
  if (singleTarget) {
    decl.prop = singleTarget;
    return;
  }

  const duplicateTarget = DUPLICATE_VALUE_LOGICAL_PROP_MAP[prop];
  if (duplicateTarget) {
    const [firstProp, secondProp] = duplicateTarget;
    decl.cloneBefore({ prop: firstProp, value: decl.value });
    decl.cloneBefore({ prop: secondProp, value: decl.value });
    decl.remove();
    return;
  }

  const pairTarget = PAIR_LOGICAL_PROP_MAP[prop];
  if (pairTarget) {
    const [firstProp, secondProp] = pairTarget;
    const tokens = splitTopLevelWhitespace(decl.value);
    const firstVal = tokens[0] ?? decl.value;
    const secondVal = tokens[1] ?? firstVal;
    decl.cloneBefore({ prop: firstProp, value: firstVal });
    decl.cloneBefore({ prop: secondProp, value: secondVal });
    decl.remove();
    return;
  }

  if (prop === "inset") {
    const tokens = splitTopLevelWhitespace(decl.value);
    const top = tokens[0] ?? decl.value;
    const right = tokens[1] ?? top;
    const bottom = tokens[2] ?? top;
    const left = tokens[3] ?? right;
    decl.cloneBefore({ prop: "top", value: top });
    decl.cloneBefore({ prop: "right", value: right });
    decl.cloneBefore({ prop: "bottom", value: bottom });
    decl.cloneBefore({ prop: "left", value: left });
    decl.remove();
  }
}

export function postcssWebosCompat(): Plugin {
  return {
    postcssPlugin: "postcss-webos-compat",
    Once(root: Root) {
      const rules: Rule[] = [];
      root.walkRules((rule) => {
        rules.push(rule);
      });
      for (const rule of rules) {
        transformRuleSelectors(rule);
      }

      const decls: Declaration[] = [];
      root.walkDecls((decl) => {
        decls.push(decl);
      });
      for (const decl of decls) {
        transformDeclaration(decl);
      }
    },
  };
}
