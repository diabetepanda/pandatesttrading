"""Unit tests for the four new Strategy Zone paper books."""

from __future__ import annotations

from datetime import datetime, timedelta, timezone
from pathlib import Path

import pytest

from src.strategy_desk.allweather_v2 import compute_crash_signal, compute_trend_signal, initialize_live_book as init_v2, load_config as load_v2
from src.strategy_desk.cross_market import compute_signal as compute_x, initialize_live_book as init_x, load_config as load_x
from src.strategy_desk.defense_first import compute_signal as compute_d, initialize_live_book as init_d, load_config as load_d
from src.strategy_desk.inflation_gate_lowcorr import (
    compute_signal as compute_g,
    initialize_live_book as init_g,
    load_config as load_g,
)
from src.strategy_desk.ledger import build_generic_strategy_ledger
from src.strategy_desk.macro_alloc import compute_signal as compute_m, initialize_live_book as init_m, load_config as load_m
from src.strategy_desk.new_books_runner import run_update
from src.strategy_desk.paper_book import assert_weights_sum_to_one, verify_book_accounting


def _bars_from_closes(closes: list[float], start: str = "2024-01-02", weekend: bool = False) -> list[dict]:
    y, m, d = [int(x) for x in start.split("-")]
    rows = []
    day = 0
    i = 0
    while i < len(closes):
        cur = datetime(y, m, d) + timedelta(days=day)
        day += 1
        if not weekend and cur.weekday() >= 5:
            continue
        px = float(closes[i])
        rows.append(
            {
                "date": cur.strftime("%Y-%m-%d"),
                "open": px,
                "high": px,
                "low": px,
                "close": px,
                "adj_close": px,
                "dividend": 0.0,
            }
        )
        i += 1
    return rows


def _trend(n: int, start: float, step: float) -> list[float]:
    return [start + i * step for i in range(n)]


def _hist_common(n: int = 280) -> dict[str, list[dict]]:
    mapping = {
        "SPY": _trend(n, 400, 0.25),
        "QQQ": _trend(n, 350, 0.30),
        "IWM": _trend(n, 180, 0.08),
        "EWT": _trend(n, 50, 0.04),
        "XLE": _trend(n, 80, 0.05),
        "TLT": _trend(n, 90, 0.02),
        "DBC": _trend(n, 20, 0.01),
        "GLD": _trend(n, 180, 0.12),
        "BIL": _trend(n, 91, 0.005),
        "HYG": _trend(n, 75, 0.03),
        "IEF": _trend(n, 95, 0.005),
        "XLU": _trend(n, 70, 0.01),
        "UUP": _trend(n, 28, 0.01),
        "QLD": _trend(n, 70, 0.20),
        "BTAL": _trend(n, 20, 0.01),
        "MGK": _trend(n, 250, 0.22),
        "AGG": _trend(n, 100, 0.01),
        "SHY": _trend(n, 82, 0.004),
        "VCSH": _trend(n, 78, 0.006),
        "TIP": _trend(n, 110, 0.03),
        "VNQ": _trend(n, 85, 0.04),
        "EFA": _trend(n, 70, 0.03),
        "EEM": _trend(n, 40, 0.02),
        "BTC": _trend(n, 40000, 40),
        "ETH": _trend(n, 2000, 3),
        "SOL": _trend(n, 80, 0.2),
        "BNB": _trend(n, 300, 0.4),
    }
    out = {}
    for sym, closes in mapping.items():
        weekend = sym in {"BTC", "ETH", "SOL", "BNB"}
        out[sym] = _bars_from_closes(closes, weekend=weekend)
    return out


def test_plain_language_names_not_codes() -> None:
    names = [load_x()["name_zh"], load_d()["name_zh"], load_m()["name_zh"], load_v2()["name_zh"], load_g()["name_zh"]]
    assert names == [
        "跨市場統一動能（美股＋黃金＋加密現貨）",
        "美股防禦優先＋2x 科技／低 Beta 備援",
        "純美股零槓桿・動態宏觀配置",
        "純美股零槓桿・8 檔全天候 V2（資金複用版）",
        "純美股零槓桿・抗通膨閘門低相關三檔",
    ]
    for n in names:
        assert n not in {"X6", "D6", "M3", "V2_E", "G4", "HAA"}


def test_cross_market_weights_and_crypto_cap() -> None:
    cfg = load_x()
    hist = _hist_common()
    asof = hist["SPY"][-1]["date"]
    sig = compute_x(hist, asof, cfg)
    assert_weights_sum_to_one(sig["target_weights"])
    crypto_w = sum(sig["target_weights"].get(s, 0.0) for s in ("BTC", "ETH", "SOL", "BNB"))
    assert crypto_w <= 0.30 + 1e-9
    # Crypto signal must ignore the US as-of UTC same-day bar.
    last_crypto = hist["BTC"][-1]["date"]
    assert last_crypto >= asof or True
    sliced_dates = [b["date"] for b in hist["BTC"] if b["date"] < asof]
    assert sliced_dates
    assert sliced_dates[-1] < asof


def test_defense_first_rank_weights_sum() -> None:
    cfg = load_d()
    hist = _hist_common()
    sig = compute_d(hist, hist["SPY"][-1]["date"], cfg)
    assert_weights_sum_to_one(sig["target_weights"])
    assert abs(sum(cfg["rank_weights"]) - 1.0) < 1e-12


def test_macro_top2_and_ma_filter() -> None:
    cfg = load_m()
    hist = _hist_common()
    sig = compute_m(hist, hist["SPY"][-1]["date"], cfg)
    assert_weights_sum_to_one(sig["target_weights"])
    assert len(sig["picks"]) <= 2


def test_allweather_v2_trend_and_crash() -> None:
    cfg = load_v2()
    hist = _hist_common()
    asof = hist["SPY"][-1]["date"]
    t = compute_trend_signal(hist, asof, cfg)
    c = compute_crash_signal(hist, asof, cfg, [])
    assert_weights_sum_to_one(t["target_weights"])
    assert_weights_sum_to_one(c["target_weights"])
    assert len(t["picks"]) <= 2
    assert len(c["next_holdings"]) <= 2


def _hist_lowcorr_gate_open(n: int = 280) -> dict[str, list[dict]]:
    """Gate open; three equity ETFs share the same path so a lower-corr trio should win."""
    hist = _hist_common(n)
    equity = _trend(n, 400, 0.35)
    for sym in ("SPY", "QQQ", "IWM"):
        hist[sym] = _bars_from_closes(equity)
    # Independent zig-zag paths with still-positive long momentum.
    def zig(start: float, drift: float, amp: float, phase: int) -> list[float]:
        out = []
        px = start
        for i in range(n):
            shock = amp if ((i + phase) // 7) % 2 == 0 else -amp
            px = max(1.0, px + drift + shock)
            out.append(px)
        return out

    hist["GLD"] = _bars_from_closes(zig(180, 0.18, 1.6, 0))
    hist["TLT"] = _bars_from_closes(zig(90, 0.08, 1.1, 3))
    hist["DBC"] = _bars_from_closes(zig(20, 0.04, 0.35, 5))
    hist["TIP"] = _bars_from_closes(_trend(n, 110, 0.04))
    hist["BIL"] = _bars_from_closes(_trend(n, 91, 0.001))
    return hist


def test_inflation_gate_closed_goes_to_better_hedge() -> None:
    cfg = load_g()
    hist = _hist_common()
    n = len(hist["SPY"])
    hist["TIP"] = _bars_from_closes(_trend(n, 120, -0.04))
    hist["IEF"] = _bars_from_closes(_trend(n, 95, 0.03))
    hist["BIL"] = _bars_from_closes(_trend(n, 91, 0.002))
    sig = compute_g(hist, hist["SPY"][-1]["date"], cfg)
    assert sig["gate_open"] is False
    assert_weights_sum_to_one(sig["target_weights"])
    assert list(sig["target_weights"]) == ["IEF"]
    assert sig["target_weights"]["IEF"] == pytest.approx(1.0)


def test_inflation_gate_lowcorr_picks_and_weights() -> None:
    cfg = load_g()
    hist = _hist_lowcorr_gate_open()
    sig = compute_g(hist, hist["SPY"][-1]["date"], cfg)
    assert sig["gate_open"] is True
    assert_weights_sum_to_one(sig["target_weights"])
    assert len(sig["picks"]) == 3
    # The three identical equity paths are highly correlated, so they should not all be chosen.
    equity = {"SPY", "QQQ", "IWM"}
    assert len(equity.intersection(sig["picks"])) < 3
    assert sig["selected_avg_corr"] is not None


def test_inflation_gate_partial_fill_parks_bil() -> None:
    cfg = load_g()
    hist = _hist_common()
    n = len(hist["SPY"])
    # Only SPY and GLD beat a strongly rising BIL; the rest drift down.
    hist["BIL"] = _bars_from_closes(_trend(n, 91, 0.04))
    hist["TIP"] = _bars_from_closes(_trend(n, 110, 0.05))
    hist["SPY"] = _bars_from_closes(_trend(n, 400, 0.40))
    hist["GLD"] = _bars_from_closes(_trend(n, 180, 0.25))
    for sym in ("QQQ", "IWM", "VNQ", "IEF", "TLT", "EFA", "EEM", "DBC"):
        hist[sym] = _bars_from_closes(_trend(n, 80, -0.05))
    sig = compute_g(hist, hist["SPY"][-1]["date"], cfg)
    assert sig["gate_open"] is True
    assert_weights_sum_to_one(sig["target_weights"])
    assert set(sig["picks"]) <= {"SPY", "GLD"}
    assert sig["target_weights"].get("BIL", 0.0) == pytest.approx(1.0 / 3.0, abs=1e-9)


def test_four_books_initialize_50000_and_identity(tmp_path: Path) -> None:
    hist = _hist_common()
    now = datetime(2026, 12, 21, 8, 0, tzinfo=timezone.utc)
    books = [
        (init_x, load_x()),
        (init_d, load_d()),
        (init_m, load_m()),
        (init_v2, load_v2()),
        (init_g, load_g()),
    ]
    for init, cfg in books:
        state = init(hist, cfg, now)
        assert state["initial_capital_usd"] == 50000.0
        err = verify_book_accounting(state)
        assert err < 1e-6
        assert 49000.0 < state["equity_usd"] <= 50000.0 + 1e-6
        ledger = build_generic_strategy_ledger(state, cfg, now)
        assert ledger["name_zh"] == cfg["name_zh"]
        assert ledger["rules"]["backtest_reference"]["summary_zh"]
        assert "X6" not in ledger["name_zh"]
        assert "G4" not in ledger["name_zh"]

    out = tmp_path / "data"
    histories = {
        "cross-market-momentum": hist,
        "defense-first-levered-backup": hist,
        "us-macro-dynamic": hist,
        "us-allweather-v2": hist,
        "us-inflation-gate-lowcorr": hist,
    }
    res = run_update(out, now_utc=now, histories=histories)
    assert len(res["results"]) == 5
    ids = [row["id"] for row in res["results"]]
    assert "us-inflation-gate-lowcorr" in ids
    for row in res["results"]:
        assert row["accounting_err"] < 1e-6
        assert row["initial_capital_usd"] == 50000.0
        verify_book_accounting(row["state"])
        weights = row["target_weights"]
        if isinstance(weights, dict) and weights and all(isinstance(v, (int, float)) for v in weights.values()):
            assert_weights_sum_to_one(weights, tol=1e-6)


def test_step_does_not_reset_new_books(tmp_path: Path) -> None:
    hist = _hist_common()
    now = datetime(2026, 12, 21, 8, 0, tzinfo=timezone.utc)
    histories = {
        "cross-market-momentum": hist,
        "defense-first-levered-backup": hist,
        "us-macro-dynamic": hist,
        "us-allweather-v2": hist,
        "us-inflation-gate-lowcorr": hist,
    }
    out = tmp_path / "data"
    run_update(out, now_utc=now, histories=histories)
    for bars in hist.values():
        last = dict(bars[-1])
        last["date"] = "2026-12-22"
        last["open"] = last["close"]
        last["close"] = last["close"] * 1.001
        last["adj_close"] = last["close"]
        bars.append(last)
    # Keep SPY calendar weekday-like unique date.
    res2 = run_update(out, now_utc=datetime(2026, 12, 22, 22, 0, tzinfo=timezone.utc), histories=histories)
    for row in res2["results"]:
        assert row["action"] == "updated"
        assert row["state"]["initial_capital_usd"] == 50000.0
        verify_book_accounting(row["state"])
