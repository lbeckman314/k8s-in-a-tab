// The styles, and the picker for them. The page keeps its cluster when the style changes.
export const STYLES = {
  "tab": "Browser tab", "nf": "nf-ga4gh demo", "material": "Material 3", "datasheet": "Datasheet", "swiss": "Swiss poster",
  "control": "Control room", "desktop": "Desktop windows", "nineties": "Nineties", "blueprint": "Blueprint", "focus": "Terminal first",
  "brutal": "Brutalist", "news": "Newspaper", "harbor": "Harbor", "phosphor": "Phosphor", "editor": "Code editor", "aurora": "Aurora",
  "clay": "Clay", "plain": "Plain", "transit": "Transit map", "arcade": "Arcade", "metrics": "Metrics wall", "notebook": "Lab notebook",
  "stage": "Cluster first", "stars": "Night sky", "garden": "Pea garden", "print": "Risograph",
};
const DARK = ["#1b1f27", "#ff6b6b", "#4ccf8a", "#f0c24b", "#6c9bff", "#d08bff", "#3fd0d4", "#d5dbe6", "#7a8599", "#ff8f8f", "#7ce3ab", "#ffd976", "#93b6ff", "#e0b0ff", "#7ce7ea", "#ffffff"];
const LIGHT = ["#1c1f24", "#b3261e", "#176b3a", "#7a5200", "#1c4fc4", "#8027a8", "#0b6670", "#5b6270", "#6b7280", "#c0362c", "#1d7a45", "#8a5d00", "#2b5fdc", "#9436bd", "#0f7580", "#14161a"];
const NAMES = ["black", "red", "green", "yellow", "blue", "magenta", "cyan", "white", "brightBlack", "brightRed", "brightGreen", "brightYellow", "brightBlue", "brightMagenta", "brightCyan", "brightWhite"];

// The terminal's colours, from the style's variables
export function terminalTheme() {
  const css = getComputedStyle(document.documentElement), v = (name) => css.getPropertyValue(name).trim();
  const colors = v("--terminal") === "light" ? LIGHT : DARK, one = v("--terminal-only"); // one: a screen of one colour
  return {
    background: v("--screen"), foreground: v("--screen-ink"), cursor: v("--screen-ink"), selectionBackground: "#6c9bff66",
    ...Object.fromEntries(NAMES.map((name, i) => [name, one && i && i !== 8 ? one : colors[i]])),
  };
}

export function setUpStyles(changed) {
  const names = Object.keys(STYLES), root = document.documentElement, select = document.getElementById("style-name");
  for (const [name, label] of Object.entries(STYLES)) select.append(new Option(label, name));
  let link = document.getElementById("style");
  const use = (name, keep = true) => {
    const next = link.cloneNode();
    next.href = `styles/${name}.css`;
    const old = link;
    next.onload = () => {
      old.remove();
      root.dataset.style = name;
      changed();
    };
    old.after(next);
    link = next;
    select.value = name;
    if (keep) localStorage.setItem("k8s-in-a-tab-style", name);
  };
  const by = (n) => () => use(names[(names.indexOf(select.value) + n + names.length) % names.length]);
  select.onchange = () => use(select.value);
  document.getElementById("style-before").onclick = by(-1);
  document.getElementById("style-next").onclick = by(1);
  const asked = [new URLSearchParams(location.search).get("style"), localStorage.getItem("k8s-in-a-tab-style"), names[0]].find((name) => STYLES[name]);
  use(asked, false);
}
