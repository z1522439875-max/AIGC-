# 逐镜分析与同步规范

## 1. 输入探测

先读取源视频，不凭播放器显示值估算时长。

```powershell
ffprobe -v error -show_entries stream=index,codec_type,codec_name,width,height,r_frame_rate,duration -show_entries format=duration -of json "SOURCE.mp4"
```

记录：

- `sourceDuration`：视频主时间轴的精确秒数。
- `fps`：用于边界容差和逐帧抽查。
- 视频与音频流：确认是否存在原声及两者结尾差异。
- 源分辨率和方向：只影响空间排版，不得改变时间映射。

若音频只比视频短极少量，不要循环、补帧或逐镜重拼；保留原轨并在报告中说明尾部差异。

## 2. 镜头数据

每个镜头至少使用以下结构：

```json
{
  "id": "001",
  "start": 0.0,
  "end": 2.367,
  "duration": 2.367,
  "image": "人物从门口进入，停在桌前",
  "shotSize": "中景",
  "camera": "固定机位，轻微手持感",
  "prompt": "人物、场景、构图、光线、动作、镜头与视觉风格的可复现拆解",
  "dramaturgy": "建立人物处境，并为下一镜动作制造预期",
  "thumbnailTime": 0.5
}
```

六列必须依次为：

1. 镜号
2. 画面
3. 景别
4. 运镜
5. 提示词拆解
6. 剧作分析

填写原则：

- `画面`：只写镜头中可见的人物、动作、环境、道具和构图。
- `景别`：使用大远景、远景、全景、中景、中近景、近景、特写等常用术语；无法唯一判断时写组合值。
- `运镜`：区分固定、推、拉、摇、移、跟、升降、手持、变焦及主体运动，不把人物走动误写成摄影机移动。
- `提示词拆解`：写可复现的视觉构成，不承诺能一条提示词还原人物身份或受版权保护的具体风格。
- `剧作分析`：描述信息功能、情绪变化、冲突、铺垫、转折或承接；推测使用“可能”“用于”等措辞。
- `thumbnailTime`：取 `start + min(0.5, duration / 2)`，并确保落在镜头内部。

## 3. 真实切镜与连续性

以可见编辑变化为边界，包括硬切、闪切、叠化起止或明确的场景切换。镜头很短也保留真实时长，不人为拉长。

完成初稿后检查：

```text
shots[0].start == 0
shot.duration == shot.end - shot.start
shot[i].end == shot[i + 1].start
shots[last].end == sourceDuration
```

允许的数值容差不超过 `1 / fps`。若相邻边界仅因小数舍入错开，在目检后统一为同一时间点；不要靠隐藏缝隙或重叠掩盖问题。

在每个候选切点抽取 `t - 1 frame`、`t`、`t + 1 frame`。叠化没有唯一瞬时边界时，选择视觉主导权改变的时刻并保持一致，同时在分析记录中标明这是编辑判断。

## 4. 长片并行分析

将长片分配给多个分析者时：

1. 使用连续时间段，并在每个分段点两侧至少保留 1 至 2 秒重叠。
2. 要求所有结果使用源片绝对时间，不从分段文件的 0 秒重新计时。
3. 合并后按 `start` 排序，比较重叠区的画面描述、缩略图和前后帧。
4. 若分段点前后仍是同一构图、同一动作连续体且没有编辑变化，合并为一个镜头。
5. 若两份结果对边界判断不同，回看源片逐帧裁决；禁止为了保留两份结果而制造假切点。
6. 重新编号，并再次执行首尾覆盖、无缝连续和总时长检查。

分段边界只是分析任务的边界，不是镜头边界。

## 5. HyperFrames 同步实现

直接引用源 MP4 作为画面和原声音轨。不要生成 `tutorial-montage.mp4`、固定镜长代理文件或变速副本。

时间映射遵循：

```text
composition time t == source media time t == shot-table time t
```

按真实边界搜索当前镜头，可使用二分查找：

```js
function shotIndexAt(time, shots) {
  if (time >= shots.at(-1).end) return shots.length - 1;

  let low = 0;
  let high = shots.length - 1;
  while (low <= high) {
    const mid = (low + high) >> 1;
    if (shots[mid].start <= time) low = mid + 1;
    else high = mid - 1;
  }
  return Math.max(0, high);
}
```

当前镜头进度：

```js
const progress = Math.max(0, Math.min(1,
  (time - shot.start) / (shot.end - shot.start)
));
```

界面规则：

- 默认画布为 720x960、30 fps；用户明确要求其他规格时再调整。
- 上方持续显示源片，下方保持六列标题和当前镜头高亮。
- 仅渲染邻近行，并在切镜时更新槽位；不要把数十行全部堆在画布外。
- 当前行保持时间等于该镜真实时长。短镜头使用瞬时切换或缩短动效，动效不得跨入下一镜。
- 进度条、缩略图和镜号全部读取同一个镜头对象，避免各自使用不同索引算法。
- 空间裁切沿用用户批准的设计。若用户要求“完整画幅”，使用 `contain`；无论 `contain` 或 `cover`，都不得改变播放速度和时间轴。

## 6. 预览验收

构建后先运行当前项目声明版本的 HyperFrames 工具，不静默升级版本：

```powershell
npx hyperframes lint --json
npx hyperframes check --snapshots --at 0.5,25,50,75,100 --json
```

根据实际时长替换快照时间，至少覆盖：

- `0.5s` 和 `sourceDuration - 0.5s`。
- 全片约 25%、50%、75% 的位置。
- 每个并行分析分段点。
- 若干短镜头、长镜头和切镜点前后。
- 最长文案行，确认没有遮挡、溢出或不可读缩放。

逐个确认上方源画面、当前镜号、当前行缩略图和内容属于同一时刻。然后打开 Studio，从头部、中段、尾部实际播放，并让用户批准预览。用户未批准时停在预览阶段，不渲染最终 MP4。

## 7. 最终渲染验收

渲染后再次探测最终文件：

```powershell
ffprobe -v error -show_entries stream=codec_type,codec_name,width,height,r_frame_rate,duration -show_entries format=duration,size -of json "FINAL.mp4"
```

必须确认：

- 分辨率为配置值，默认 720x960。
- 帧率为配置值，默认 30 fps。
- 成片时长与 `sourceDuration` 相差不超过一帧。
- 视频为 H.264，音频为 AAC；若源片本来没有音轨，明确说明。
- 抽取开头、中段、结尾、并行分段点和若干切镜边界帧，确认顶部画面与源片同时间点一致。
- 在抽帧中核对镜号、缩略图、当前行和进度状态；必要时裁出顶部区域与源片同帧做视觉相似度比较。
- 播放检查原声连续，无逐镜抽吸、重复、跳音或提前结束的持续性漂移。

只有这些检查实际通过后，才将最终 MP4 标记为“已验证完成”。
