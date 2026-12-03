export function supportsFlexGap(doc: Document = document): boolean {
  if (!doc.body) {
    return true;
  }

  const flex = doc.createElement("div");
  flex.style.display = "flex";
  flex.style.flexDirection = "column";
  flex.style.rowGap = "10px";
  flex.style.position = "absolute";
  flex.style.visibility = "hidden";
  flex.style.pointerEvents = "none";

  flex.appendChild(doc.createElement("div"));
  flex.appendChild(doc.createElement("div"));

  doc.body.appendChild(flex);
  const supported = flex.scrollHeight >= 5;
  flex.remove();
  return supported;
}

export function applyFlexGapFallbackClass(doc: Document = document): boolean {
  const needsFallback = !supportsFlexGap(doc);
  doc.documentElement.classList.toggle("no-flex-gap", needsFallback);
  return needsFallback;
}
