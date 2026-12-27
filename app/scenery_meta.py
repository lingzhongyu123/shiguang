"""41 张风景封面的主题池与确定性分配（每篇日记拥有固定且契合主题的封面）。"""
import hashlib

ALL_SCENERIES = (
    "huangshan", "zhangjiajie", "grand-teton", "paradise-valley", "li-river",
    "five-flower-lake", "everest", "yosemite", "moraine-lake", "dolomites",
    "qinghai-lake", "zhangye-danxia", "nam-tso", "kirkjufell", "bromo",
    "cuernos", "west-lake", "erhai", "tian-shan", "yading",
    "mt-fuji", "lake-louise", "matterhorn", "milford-sound", "meili",
    "sayram", "changbai", "lofoten", "grand-canyon", "skye",
    "hallstatt", "aurora", "lugu-lake", "siguniang", "lake-bled",
    "lauterbrunnen", "plitvice", "geiranger", "crater-lake", "machu-picchu",
    "monument-valley",
    "wugong-mountain", "arashiyama-bamboo", "kanas-lake", "patagonia-fitzroy",
    "swiss-alps-ridge", "alpine-dawn-peak", "misty-pine-forest", "autumn-woodland",
    "emerald-woods", "mirror-alpine-lake", "twilight-lake", "waterfall-valley",
    "snowy-ridge",
)
VALID_SCENERIES = frozenset(ALL_SCENERIES)

# 主题风景池：学习科研→雪山远峰；平静日常→湖泊森林；人生转折→山路峡谷；期待未来→日出晨曦极光
THEME_POOLS = {
    "research": ("everest", "yading", "matterhorn", "meili", "siguniang", "grand-teton", "cuernos", "mt-fuji", "lauterbrunnen", "huangshan", "patagonia-fitzroy", "waterfall-valley"),
    "turning": ("zhangjiajie", "dolomites", "grand-canyon", "monument-valley", "machu-picchu", "zhangye-danxia", "skye", "kirkjufell", "geiranger", "milford-sound", "swiss-alps-ridge", "alpine-dawn-peak", "wugong-mountain"),
    "future": ("bromo", "aurora", "changbai", "sayram", "nam-tso", "qinghai-lake", "paradise-valley", "mt-fuji", "snowy-ridge", "patagonia-fitzroy"),
    "calm": ("west-lake", "erhai", "li-river", "five-flower-lake", "moraine-lake", "lake-louise", "lugu-lake", "lake-bled", "hallstatt", "plitvice", "yosemite", "tian-shan", "lofoten", "crater-lake", "kanas-lake", "arashiyama-bamboo", "misty-pine-forest", "autumn-woodland", "emerald-woods", "mirror-alpine-lake", "twilight-lake"),
}

THEME_KEYWORDS = (
    ("research", ("科研", "论文", "实验", "导师", "组会", "课题", "研究", "算法", "模型", "代码", "学习", "考试", "绩点", "课程", "项目", "毕业")),
    ("turning", ("转折", "决定", "选择", "方向", "放弃", "重新开始", "迷茫", "改变", "突破", "换", "离职", "申请", "面试", "机会")),
    ("future", ("未来", "期待", "希望", "目标", "计划", "梦想", "明年", "以后", "日出", "出发", "愿望", "开始")),
)


def pick_cover_scenery(text="", mode="", seed=0):
    """按内容主题确定性挑选一张风景封面；同内容同编号结果稳定不变。"""
    src = f"{mode or ''} {text or ''}"
    chosen_pool = THEME_POOLS["calm"]
    best_hits = 0
    for theme, kws in THEME_KEYWORDS:
        hits = sum(1 for kw in kws if kw in src)
        if hits > best_hits:
            best_hits = hits
            chosen_pool = THEME_POOLS[theme]
    h = hashlib.sha256(f"{seed}:{(text or '')[:120]}".encode("utf-8", errors="ignore")).digest()
    idx = int.from_bytes(h[:4], "big") % len(chosen_pool)
    return chosen_pool[idx]
