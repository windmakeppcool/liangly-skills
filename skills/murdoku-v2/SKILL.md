---
name: murdoku-v2
description: 解"谋杀数独"（MURDOKU）推理谜题。当用户给出游戏截图或盘面描述，要求输出解题过程、讲清推理依据并给出最终答案。
---

# 谋杀数独（MURDOKU）解题技能

## 0. 运行环境

技能自带 Python 虚拟环境 `.venv`（Python 3.13 + opencv + numpy），依赖见 `requirements.txt`。
所有脚本一律用 `.venv/bin/python` 运行；新机器上先建环境：

```bash
cd skills/murdoku-v2
python3.13 -m venv .venv
.venv/bin/python -m pip install -r requirements.txt
```

## 1. 规则

基础规则见 [reference/rules.md](reference/rules.md)。进入推理前必须先通读并遵守，尤其是：
- 放置规则（K 名角色每行每列各出现一次）
- 格子可用性（可放 / 不可放，见可用性字典）
- 房间定义（粗线划分、可含多种地面、区域名以图上浮动文字标签为准）
- 凶手判定（与被害者单独同房者 = 凶手）

## 2. 解题流程（四阶段）

### 阶段 1 —— 脚本洗图（机器）

用 `extract_board.py parse` 把截图解析成结构化数据与产物图：

```bash
.venv/bin/python scripts/extract_board.py parse <截图.jpg> --out out/
```

产物（`out/` 下）：
- `board.json` —— 81 格的模板匹配结果（element / 匹配分 / 平均色），供阶段 2 引用
- `board.png`（归一化棋盘）、`cells/*.png`（单格像素块）、`annotated.png`（标注图）
- `unmatched.png`（未识别格拼接图，全识别时不存在）、`suspects.png`（左侧嫌疑人面板）

元素库维护（需要时才用）：
```bash
.venv/bin/python scripts/extract_board.py list                          # 列出元素
.venv/bin/python scripts/extract_board.py add <截图> --cells R1C2,R2C2 --name 花丛草地 --category 装饰 --no-placeable
.venv/bin/python scripts/extract_board.py calibrate <截图> --write      # 重标定匹配阈值
```

### 阶段 2 —— 多模态模型读题（人 + 模型）

脚本只做模板匹配，**不负责区域划分**。以下判断必须由你（读图的多模态模型）完成，
全部写入 `puzzle.json`：

1. **区域划分**：看 `board.png` / 原图上的粗黑线，把 81 格归入各房间。房间名以图上
   浮动文字标签（如 祭坛/小教堂/西院/门廊/东院）为准。粗线可被家具轮廓干扰，判据：
   - 贯穿的粗黑线才是房间边界；细灰线只是格线，不切房间
   - 同一房间内可以有不同地面（草地/地砖/过道），**不要凭地面颜色切房间**
   - 房间必须四邻接连通
2. **读元素**：以 `board.json` 的模板匹配为准；`unmatched.png` / 存疑格对照 `cells/*.png` 补全。
3. **读嫌疑人**：看 `suspects.png`，把每个人名、性别（♂/♀）、供词原文抄进 `suspects`。
4. **读通用线索**：面板上"通用线索"下的句子抄进 `global_clues`（常是房间人数/性别约束）。

`puzzle.json` 字段与校验规则见 [reference/puzzle-schema.json](reference/puzzle-schema.json)。
已有一份完整示例：[reference/examples/白色婚礼.puzzle.json](reference/examples/白色婚礼.puzzle.json)。

**硬性要求（读题时）：**
- 拿不准的格子/边界**禁止脑补**，必须标进 `resolution_notes` 供人工确认；
  确认结果回写后再继续。
- 每一条由你补全的判断（房间归属、元素修正、供词）都要在 `resolution_notes`
  写明依据：看了哪张图、看到了什么、为什么这么判。

### 阶段 2.5 —— 机器校验

```bash
.venv/bin/python scripts/extract_board.py validate out/puzzle.json
```

校验不通过（errors 非空）必须回修重跑；警告（warnings）可接受，但要心中有数。

### 阶段 3 —— 纯正向逻辑推理

加载 `puzzle.json` 后推理，**严格约束：**

- **禁止**写递归 / 回溯 / 剪枝程序去凑答案。每一步都必须是可独立陈述的正向推导：
  "因为 A、B，所以 C"。
- 每一步推理写清依据（哪条线索 + 哪条规则 + 盘面上哪些格），输出"候选集如何收缩"。
- 线索不足时先做能做的收缩，得到的新结论作为下一步前提（正向链式），直到唯一解。
- 最终输出格式见下节。

## 3. 输出格式

```
# 题目：<案件名>（<N>x<N>）

## 棋盘状态
（9x9 表格：每格 数字/符号 + 房间名，人物用名字缩写标注）

## 嫌疑人信息
- <姓名>（♂/♀）：<供词>

## 通用线索
- <全局线索原文>

## 推理过程
### 第 1 步：<结论>
依据：<线索原文> + <规则> + <盘面事实>
（排除/锁定：<格列表，逐一说明>）

### 第 2 步：<结论>
...

## 最终答案
- 凶手：<姓名>（与被害者 <姓名> 单独同处 <房间名>）
- 全部人员位置：<每人的格子 + 房间>
```

## 4. 自查清单（输出前）

- [ ] 每行每列各 1 人，无同行/同列冲突
- [ ] 人物都在可放格上；桌子/树/花丛上没有站人
- [ ] 每条线索都被"用上"且被满足（而不是被忽略）
- [ ] 凶手房间恰好 2 人（被害者 + 凶手）
- [ ] 推理每步都是正向推导，无递归 / 无"假设-试错"
