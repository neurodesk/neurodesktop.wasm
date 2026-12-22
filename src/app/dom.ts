export const $ = <T extends HTMLElement>(selector: string): T => document.querySelector<T>(selector)!;

export function errorText(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

export function button(
  label: string,
  title: string,
  onClick: (event: MouseEvent) => void,
): HTMLButtonElement {
  const element = document.createElement("button");
  element.type = "button";
  element.textContent = label;
  element.title = title;
  element.addEventListener("click", onClick);
  return element;
}
