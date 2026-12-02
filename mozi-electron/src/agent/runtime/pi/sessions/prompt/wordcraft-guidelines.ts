/** Minimal guideline for operating the desktop WordCraft app (currently previewing documents). */
export const WORDCRAFT_GUIDELINES: readonly string[] = [
  `WordCraft 桌面工具（wordcraft）：
当需要在桌面打开或刷新查看已落盘的 .docx（或 .doc/.odt/.rtf）文档时，调用 wordcraft(action="preview", path=...) 复用单例 WordCraft 窗口打开或原地重新加载最新文件，不要在 bash 中直接前台运行 wordcraft 以免阻塞会话或弹出重复窗口。若返回 status="conflict_dirty"，说明窗口中有用户未保存的手动修改，应先提示用户保存或确认后再传 forceReload=true。`,
];
