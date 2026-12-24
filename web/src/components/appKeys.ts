/** ⌘O, ⌘W, ⌘I (File Info, Update015), ⌘R / ⇧⌘R (Update014), ⌥⌘S and ⌃Tab / ⌃⇧Tab belong to the app's menu (Update007), never to the page. */
export function isAppMenuKey(e: Pick<KeyboardEvent, "key" | "code" | "metaKey" | "ctrlKey" | "altKey">): boolean {
  const key = e.key.toLowerCase();
  if (e.metaKey && !e.altKey && !e.ctrlKey && (key === "o" || key === "w" || key === "i" || key === "r")) return true;
  if (e.metaKey && e.altKey && !e.ctrlKey && e.code === "KeyS") return true;
  return e.ctrlKey && !e.metaKey && e.key === "Tab";
}
