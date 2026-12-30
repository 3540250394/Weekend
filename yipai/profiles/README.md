# 创作模板

`novel.json` 是默认兼容模板。`lyrics.json`、`music.json`、`song.json` 可以作为新书 profile。字段只决定可保存的图层与标签，AI 负责理解内容，程序负责版本、剪辑和双格式存档。

新建 MCP 工程时传 `profile="lyrics"`。已有工程调用 `profile(action="set", data=...)`，只影响后续操作，不重写旧数据。音符数组的拍号、音高和小节完整性目前只保存，不做 MIDI 渲染或音乐学验收。
