"""真实元素库重建后的行为测试。

样张与元素库标定源是同一盘面（白色婚礼 9x9），所以元素库模板记录的
source_cell 就是该格正确答案——现成的 ground truth，用来钉死 top-1 准确率。

元素库采用「每类多模板覆盖实例色差」设计：浅色地板族（白格/蓝房白/粉地毯/
粉房间/椅子）的实例色差大于类间色差，单模板无法区分，必须多模板覆盖。
"""
import pytest

import board_geometry as bg
import element_library as el
import template_match as tm
from conftest import SKILL_ROOT

ELEMENTS_JSON = SKILL_ROOT / "reference" / "elements.json"


@pytest.fixture(scope="module")
def library():
    lib = el.ElementLibrary(ELEMENTS_JSON)
    lib.load()
    return lib


@pytest.fixture(scope="module")
def template_cache(library):
    cache, _warnings = library.load_template_images()
    return cache


@pytest.fixture(scope="module")
def cells(sample_board):
    return bg.extract_cells(sample_board, 9, 50, 5)


def test_library_is_v2(library):
    assert library.data["version"] == el.ELEMENT_SCHEMA_VERSION


def test_all_recorded_cells_are_rc_format(library):
    for name, elem in library.elements.items():
        for t in elem["templates"]:
            assert bg.parse_cell_name(t["source_cell"]) is not None, \
                f"{name} 的 source_cell 仍是旧口径: {t['source_cell']}"


def test_no_legacy_letter_cells_remain(library):
    """v1 的 A1..I9 必须一条不剩"""
    import re
    pat = re.compile(r"^[A-I][1-9]$")
    leftovers = [t["source_cell"] for e in library.elements.values()
                 for t in e["templates"] if pat.match(t["source_cell"])]
    assert leftovers == []


def test_every_template_file_exists(library):
    """每条 JSON 记录的模板文件都必须真实存在。"""
    missing = [t["file"] for e in library.elements.values()
               for t in e["templates"]
               if not (library.reference_dir / t["file"]).exists()]
    assert missing == [], f"模板文件缺失: {missing[:5]}"


def test_template_filenames_are_correct_unicode(library):
    """磁盘文件名必须与 JSON 记录逐字一致——正确 Unicode，而非 cv2 本地编码乱码。

    cv2.imwrite 在 Windows 上会把中文文件名落成乱码（草地 → 鑽夊湴），
    Path.exists() 对乱码名是 False，跨机器也读不到，所以必须双向比对文件名。
    """
    recorded = {t["file"].rsplit("/", 1)[1]
                for e in library.elements.values() for t in e["templates"]}
    tdir = library.reference_dir / "templates"
    on_disk = {p.name for p in tdir.glob("*.png")}
    assert on_disk == recorded, (
        f"文件名不一致: 多出 {sorted(on_disk - recorded)[:3]}"
        f" / 缺少 {sorted(recorded - on_disk)[:3]}")
    assert (tdir / "树__R4C9.png").exists()


def test_every_element_has_templates_and_no_extras(library):
    """每类至少 1 个模板，模板总数与磁盘一一对应（无孤儿、无缺失）。

    模板数不做硬编码上限：浅色地板族（白格/蓝房白/粉地毯/粉房间/椅子）的
    实例色差大于类间色差，必须用多模板覆盖才能可靠分类——
    这也是当初放弃"每类一个模板"的原因。
    """
    assert library.elements, "元素库为空"
    total = 0
    for name, elem in library.elements.items():
        assert elem["templates"], f"{name} 没有任何模板"
        total += len(elem["templates"])
    assert total >= 11, f"模板总数过少，覆盖不足: {total}"


def test_can_place_matches_rules(library):
    assert library.is_placeable("草地") is True
    assert library.is_placeable("椅子") is True
    assert library.is_placeable("桌子") is False
    assert library.is_placeable("树") is False
    assert library.is_placeable("花丛草地") is False
    assert library.is_placeable("花丛灰") is False
    assert library.is_placeable("沙发") is None   # 规则未收录


def test_aliases_present_for_every_element(library):
    for name, elem in library.elements.items():
        assert elem.get("aliases"), f"{name} 缺少 aliases"


# ---------- golden：模板匹配应还原出标定时的元素分布 ----------
#
# 元素库按"每类多模板覆盖实例色差 + 较高色惩罚权重"标定，在样张上
# top-1 准确率应保持 100%。准确率一旦下降，说明切格/warp/模板集/打分
# 任一环节退化了，必须回修而不是放宽断言。


def test_template_self_cell_matches_own_element(library, template_cache, cells):
    """每个模板的 source_cell 都应判成自己元素。"""
    for name, elem in library.elements.items():
        for t in elem["templates"]:
            cn = t["source_cell"]
            matches = tm.match_cell(cells[cn], library, template_cache)
            assert matches, f"{cn}({name}) 无任何候选项"
            assert matches[0]["element"] == name, \
                f"{cn} 应判成 {name}，实际 {matches[0]['element']}"


def test_golden_element_map_is_fully_classified(library, template_cache, cells):
    """样张 81 格的元素分布必须被模板匹配完全还原。

    真值来自元素库标定源（同一盘面），钉死这个数字防止切格/打分退化。
    """
    truth = {
        "R1C1": "草地", "R1C2": "花丛草地", "R1C3": "白格", "R1C4": "粉房间",
        "R1C5": "桌子", "R1C6": "粉房间", "R1C7": "白格", "R1C8": "草地", "R1C9": "树",
        "R2C1": "树", "R2C2": "草地", "R2C3": "白格", "R2C4": "粉房间",
        "R2C5": "粉房间", "R2C6": "粉房间", "R2C7": "白格", "R2C8": "草地", "R2C9": "草地",
        "R3C1": "草地", "R3C2": "草地", "R3C3": "白格", "R3C4": "白格",
        "R3C5": "粉地毯", "R3C6": "花丛灰", "R3C7": "白格", "R3C8": "草地", "R3C9": "草地",
        "R4C1": "草地", "R4C2": "草地", "R4C3": "花丛灰", "R4C4": "椅子",
        "R4C5": "粉地毯", "R4C6": "椅子", "R4C7": "白格", "R4C8": "草地", "R4C9": "树",
        "R5C1": "草地", "R5C2": "草地", "R5C3": "椅子", "R5C4": "椅子",
        "R5C5": "粉地毯", "R5C6": "椅子", "R5C7": "椅子", "R5C8": "草地", "R5C9": "桌子",
        "R6C1": "花丛草地", "R6C2": "草地", "R6C3": "白格", "R6C4": "白格",
        "R6C5": "粉地毯", "R6C6": "白格", "R6C7": "白格", "R6C8": "草地", "R6C9": "草地",
        "R7C1": "草地", "R7C2": "草地", "R7C3": "花丛灰", "R7C4": "椅子",
        "R7C5": "粉地毯", "R7C6": "椅子", "R7C7": "椅子", "R7C8": "花丛草地", "R7C9": "树",
        "R8C1": "树", "R8C2": "沙发", "R8C3": "沙发", "R8C4": "花丛灰",
        "R8C5": "蓝房白", "R8C6": "蓝房白", "R8C7": "花丛草地", "R8C8": "草地", "R8C9": "草地",
        "R9C1": "草地", "R9C2": "草地", "R9C3": "沙发", "R9C4": "蓝房白",
        "R9C5": "蓝房白", "R9C6": "蓝房白", "R9C7": "草地", "R9C8": "草地", "R9C9": "草地",
    }
    thr = library.calibration["match_threshold"]
    wrong = []
    for cn, expect in truth.items():
        matches = tm.match_cell(cells[cn], library, template_cache)
        picked, _score = tm.best_match_of(matches, thr)
        if picked != expect:
            wrong.append(f"{cn}: 期望{expect} 实际{picked}")
    assert not wrong, f"top-1 准确率退化（{len(wrong)}/81 错）: {wrong[:5]}"


def test_loose_threshold_accepts_all_cells(library, template_cache, cells):
    """标定阈值下 81 格应全部被接受（无未识别格）。"""
    thr = library.calibration["match_threshold"]
    for cn in cells:
        matches = tm.match_cell(cells[cn], library, template_cache)
        picked, _score = tm.best_match_of(matches, thr)
        assert picked is not None, f"{cn} 在阈值 {thr} 下被拒"
