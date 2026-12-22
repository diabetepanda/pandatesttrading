"""CLI runner: initialize / daily-update the Strategy Zone paper books after US close."""

from __future__ import annotations

import argparse
import json
import shutil
from datetime import datetime, timezone
from pathlib import Path
from typing import Any, Callable

from src.strategy_desk import allweather_v2, cross_market, defense_first, inflation_gate_lowcorr, macro_alloc
from src.strategy_desk.ledger import build_generic_strategy_ledger
from src.strategy_desk.market_data import fetch_crypto_universe, fetch_universe_history
from src.strategy_desk.paper_book import assert_weights_sum_to_one, verify_book_accounting
from src.v2.state_io import write_json_atomic

REPO_ROOT = Path(__file__).resolve().parents[2]
SEED_DIR = REPO_ROOT / "data" / "strategies"

BOOKS: list[dict[str, Any]] = [
    {
        "cfg_loader": cross_market.load_config,
        "initialize": cross_market.initialize_live_book,
        "step": cross_market.step_to_latest,
        "state_file": "cross_market_momentum_state.json",
        "ledger_file": "cross_market_momentum.json",
        "needs_crypto": True,
        "min_bars": 180,
        "universe": lambda cfg: list(cfg["universe"]) + list(cfg["leaders"]) + [cfg["park_symbol"], "SPY"],
    },
    {
        "cfg_loader": defense_first.load_config,
        "initialize": defense_first.initialize_live_book,
        "step": defense_first.step_to_latest,
        "state_file": "defense_first_state.json",
        "ledger_file": "defense_first.json",
        "needs_crypto": False,
        "min_bars": 260,
        "universe": lambda cfg: list(cfg["defensive_universe"]) + list(cfg["backup_universe"]) + [cfg["park_symbol"], "SPY"],
    },
    {
        "cfg_loader": macro_alloc.load_config,
        "initialize": macro_alloc.initialize_live_book,
        "step": macro_alloc.step_to_latest,
        "state_file": "macro_alloc_state.json",
        "ledger_file": "macro_alloc.json",
        "needs_crypto": False,
        "min_bars": 220,
        "universe": lambda cfg: list(cfg["universe"]) + [cfg["park_symbol"], "SPY"],
    },
    {
        "cfg_loader": allweather_v2.load_config,
        "initialize": allweather_v2.initialize_live_book,
        "step": allweather_v2.step_to_latest,
        "state_file": "us_allweather_v2_state.json",
        "ledger_file": "us_allweather_v2.json",
        "needs_crypto": False,
        "min_bars": 220,
        "universe": lambda cfg: list(cfg["trend"]["universe"]) + list(cfg["crash"]["universe"]) + [cfg["park_symbol"], "SPY"],
    },
    {
        "cfg_loader": inflation_gate_lowcorr.load_config,
        "initialize": inflation_gate_lowcorr.initialize_live_book,
        "step": inflation_gate_lowcorr.step_to_latest,
        "state_file": "inflation_gate_lowcorr_state.json",
        "ledger_file": "inflation_gate_lowcorr.json",
        "needs_crypto": False,
        "min_bars": 280,
        "universe": lambda cfg: list(cfg["universe"]) + [cfg["gate_symbol"]] + list(cfg["hedge_symbols"]) + [cfg["park_symbol"], "SPY"],
    },
]


def _load_json(path: Path) -> dict[str, Any] | None:
    if not path.exists():
        return None
    return json.loads(path.read_text(encoding="utf-8"))


def _unique(symbols: list[str]) -> list[str]:
    out: list[str] = []
    for s in symbols:
        if s not in out:
            out.append(s)
    return out


def _copy_seed_if_needed(out_dir: Path, filename: str) -> None:
    dest = out_dir / "strategies" / filename
    seed = SEED_DIR / filename
    if dest.exists() or not seed.exists():
        return
    dest.parent.mkdir(parents=True, exist_ok=True)
    shutil.copy2(seed, dest)


def _card_from_ledger(ledger: dict[str, Any]) -> dict[str, Any]:
    return {
        "id": ledger["id"],
        "name_zh": ledger["name_zh"],
        "style_badge_zh": ledger.get("style_badge_zh"),
        "market_tags_zh": ledger.get("market_tags_zh"),
        "status_zh": ledger.get("status_zh"),
        "initial_capital_usd": ledger.get("initial_capital_usd"),
        "equity_usd": ledger.get("equity_usd"),
        "return_pct": ledger.get("return_pct"),
        "pnl_usd": ledger.get("pnl_usd"),
        "max_drawdown_pct": ledger.get("max_drawdown_pct"),
        "n_positions": ledger.get("n_positions"),
        "updated_at_taipei": ledger.get("updated_at_taipei"),
        "sparkline": ledger.get("sparkline") or [],
        "backtest_summary_zh": ledger.get("backtest_summary_zh"),
    }


INDEX_LEDGER_FILES = [
    "crypto_v2_dual.json",
    "us_allweather_dual.json",
    "us_allweather_v2.json",
    "cross_market_momentum.json",
    "defense_first.json",
    "macro_alloc.json",
    "inflation_gate_lowcorr.json",
]


def rebuild_strategy_index(out_dir: Path, now_utc: datetime) -> dict[str, Any]:
    strat_dir = out_dir / "strategies"
    cards: list[dict[str, Any]] = []
    for name in INDEX_LEDGER_FILES:
        ledger = _load_json(strat_dir / name) or _load_json(SEED_DIR / name)
        if ledger and ledger.get("id"):
            cards.append(_card_from_ledger(ledger))
    index = {
        "schema": "strategy_index_v1",
        "updated_at_utc": now_utc.astimezone(timezone.utc).strftime("%Y-%m-%dT%H:%M:%SZ"),
        "strategies": cards,
    }
    write_json_atomic(strat_dir / "index.json", index)
    return index


def _history_for_book(
    book: dict[str, Any],
    cfg: dict[str, Any],
    now: datetime,
    history: dict[str, list[dict[str, Any]]] | None,
) -> dict[str, list[dict[str, Any]]]:
    if history is not None:
        return history
    symbols = _unique(book["universe"](cfg))
    etf_syms = [s for s in symbols if s not in {"BTC", "ETH", "SOL", "BNB"}]
    hist = fetch_universe_history(etf_syms, period="5y", now_utc=now, min_bars=int(book["min_bars"]))
    if book["needs_crypto"]:
        hist.update(fetch_crypto_universe(["BTC", "ETH", "SOL", "BNB"], period="5y", now_utc=now))
    return hist


def run_one_book(
    book: dict[str, Any],
    out_dir: Path,
    now: datetime,
    history: dict[str, list[dict[str, Any]]] | None = None,
) -> dict[str, Any]:
    cfg = book["cfg_loader"]()
    strat_dir = out_dir / "strategies"
    strat_dir.mkdir(parents=True, exist_ok=True)
    _copy_seed_if_needed(out_dir, book["state_file"])
    _copy_seed_if_needed(out_dir, book["ledger_file"])
    state_path = strat_dir / book["state_file"]
    state = _load_json(state_path)
    hist = _history_for_book(book, cfg, now, history)
    if state is None or not state.get("initialized"):
        state = book["initialize"](hist, cfg, now)
        action = "initialized"
    else:
        before_init = float(state.get("initial_capital_usd") or 0.0)
        if abs(before_init - float(cfg["initial_capital_usd"])) > 1e-9:
            raise RuntimeError(f"{cfg['name_zh']} 既有帳本啟動資金與設定不符，拒絕覆蓋")
        state = book["step"](state, hist, cfg, now)
        action = "updated"
        if abs(float(state["initial_capital_usd"]) - before_init) > 1e-9:
            raise RuntimeError(f"{cfg['name_zh']} 偵測到啟動資金被改寫，已中止")
    err = verify_book_accounting(state)
    ledger = build_generic_strategy_ledger(state, cfg, now)
    weights = ledger.get("target_weights") or {}
    if weights:
        assert_weights_sum_to_one(weights, tol=1e-6)
    else:
        for eng in ledger.get("engines") or []:
            tw = eng.get("target_weights") or {}
            if tw:
                assert_weights_sum_to_one(tw, tol=1e-6)
    write_json_atomic(state_path, state)
    write_json_atomic(strat_dir / book["ledger_file"], ledger)
    return {
        "id": cfg["strategy_id"],
        "name_zh": cfg["name_zh"],
        "action": action,
        "equity_usd": ledger["equity_usd"],
        "initial_capital_usd": ledger["initial_capital_usd"],
        "n_positions": ledger["n_positions"],
        "last_bar_date": ledger["last_bar_date"],
        "accounting_err": err,
        "target_weights": weights or {e["id"]: e.get("target_weights") for e in ledger.get("engines") or []},
        "ledger": ledger,
        "state": state,
    }


def run_update(
    out_dir: Path,
    *,
    now_utc: datetime | None = None,
    histories: dict[str, dict[str, list[dict[str, Any]]]] | None = None,
    write_seed: bool = False,
    only: str | None = None,
) -> dict[str, Any]:
    now = (now_utc or datetime.now(timezone.utc)).astimezone(timezone.utc)
    out_dir.mkdir(parents=True, exist_ok=True)
    (out_dir / "strategies").mkdir(parents=True, exist_ok=True)
    # Preserve existing V1 / crypto seeds if the data workspace is empty.
    for name in ("us_allweather_state.json", "us_allweather_dual.json", "crypto_v2_dual.json"):
        _copy_seed_if_needed(out_dir, name)

    results = []
    for book in BOOKS:
        cfg = book["cfg_loader"]()
        if only and cfg["strategy_id"] != only:
            continue
        hist = None if histories is None else histories.get(cfg["strategy_id"])
        results.append(run_one_book(book, out_dir, now, history=hist))

    index = rebuild_strategy_index(out_dir, now)
    if write_seed:
        SEED_DIR.mkdir(parents=True, exist_ok=True)
        for book in BOOKS:
            for key in ("state_file", "ledger_file"):
                src = out_dir / "strategies" / book[key]
                if src.exists():
                    shutil.copy2(src, SEED_DIR / book[key])
        write_json_atomic(SEED_DIR / "index.json", index)
    return {"results": results, "index": index}


def main() -> None:
    parser = argparse.ArgumentParser(description="Update Signal Desk strategy paper books after US close")
    parser.add_argument("--out-dir", type=Path, required=True, help="data branch directory")
    parser.add_argument("--write-seed", action="store_true")
    parser.add_argument("--only", type=str, default=None)
    parser.add_argument("--dry-run", action="store_true", help="compute and print weights; still writes --out-dir")
    args = parser.parse_args()
    res = run_update(args.out_dir, write_seed=args.write_seed, only=args.only)
    for row in res["results"]:
        print(
            f"[策略專區] {row['name_zh']} {row['action']} last_bar={row['last_bar_date']} "
            f"equity=${row['equity_usd']:,.2f} / start=${row['initial_capital_usd']:,.2f} "
            f"positions={row['n_positions']} identity_err={row['accounting_err']:.3e} "
            f"targets={row['target_weights']}"
        )
    if args.dry_run:
        print("[dry-run] 已產出帳本與目標權重，未另外推送 data 分支。")


if __name__ == "__main__":
    main()
