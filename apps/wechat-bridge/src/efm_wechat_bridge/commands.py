"""Shared text command syntax for the Windows and Agent WeChat adapters."""

import re

PRIVATE_COMMAND = re.compile(
    r"^(?:绑定\s+\d{6}|帮助|录分帮助|转会帮助|拍卖帮助|当前设置|联赛|赛季|球队|拍卖列表|(?:赛程|阵容|拍卖|切换联赛|切换赛季|报分|晋级|转会|开始拍卖|暂停拍卖|继续拍卖|取消拍卖|恢复拍卖|审核成交|调整成交|作废成交|确认|取消|操作)(?:\s.*|[A-Za-z0-9].*)?)$"
)
GROUP_COMMAND = re.compile(
    r"^(?:帮助|查询赛程|我的赛程|开始拍卖|暂停拍卖|继续拍卖|取消拍卖|\d+|赛程(?:\s*\d+)?)$"
)


def normalize_command(text: str, group: bool = False) -> str:
    text = re.sub(r"^查询赛程(?=\s|\d|$)", "赛程", text.strip())
    if group and text == "赛程":
        return "查询赛程"
    text = re.sub(
        r"^(阵容|拍卖)\s*([ta])([1-9]\d*)(?=\s|$)",
        lambda m: f"{m[1]} {m[2].upper()}{m[3]}",
        text,
        flags=re.IGNORECASE,
    )
    if re.match(
        r"^(报分|晋级|转会|开始拍卖|暂停拍卖|继续拍卖|取消拍卖|恢复拍卖|审核成交|调整成交|作废成交)\s", text
    ):
        reason = re.search(r"\s+原因[:：]", text)
        end = reason.start() if reason else len(text)
        return (
            re.sub(
                r"\s+([mtpal])([1-9]\d*)(?=\s|$)",
                lambda m: f" {m[1].upper()}{m[2]}",
                text[:end],
                flags=re.IGNORECASE,
            )
            + text[end:]
        )
    return text
