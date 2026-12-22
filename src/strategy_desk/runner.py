"""CLI runner: initialize / daily-update the US all-weather paper book and strategy ledgers."""

from __future__ import annotations

import argparse
import json
import shutil
from datetime import datetime, timezone
from pathlib import Path
from typing import Any

from src.strategy_desk.ledger import build_crypto_v2_ledger, build_us_allweather_ledger
from src.strategy_desk.market_data import fetch_universe_history
from src.strategy_desk.us_allweather import (
    initialize_live_book,
    load_config,
    step_to_latest,
    verify_accounting,
)
from src.v2.state_io import write_json_atomic

REPO_ROOT = Path(__file__).resolve().parents[2]
SEED_DIR = REPO_ROOT / "data" / "strategies"


def _load_json(path: Path) -> dict[str, Any] | None:
    if not path.exists():
        return None
    return json.loads(path.read_text(encoding="utf-8"))


def _universe(cfg: dict[str, Any]) -> list[str]:
    a = cfg["engine_a"]
    b = cfg["engine_b"]
    syms = list(a["universe"]) + [a["park_symbol"]] + list(b["universe"]) + [b["park_symbol"]]
    out: list[str] = []
    for s in syms:
        if s not in out:
            out.append(s)
    return out


def _copy_seed_if_needed(out_dir: Path) -> None:
    dest_state = out_dir / "strategies" / "us_allweather_state.json"
    seed_state = SEED_DIR / "us_allweather_state.json"
    if dest_state.exists() or not seed_state.exists():
        return
    dest_state.parent.mkdir(parents=True, exist_ok=True)
    shutil.copy2(seed_state, dest_state)
    seed_ledger = SEED_DIR / "us_allweather_dual.json"
    if seed_ledger.exists():
        shutil.copy2(seed_ledger, dest_state.parent / "us_allweather_dual.json")


def run_update(
    out_dir: Path,
    *,
    config_path: Path | None = None,
    now_utc: datetime | None = None,
    history: dict[str, list[dict[str, Any]]] | None = None,
    write_seed: bool = False,
) -> dict[str, Any]:
    now = (now_utc or datetime.now(timezone.utc)).astimezone(timezone.utc)
    cfg = load_config(config_path)
    out_dir.mkdir(parents=True, exist_ok=True)
    strat_dir = out_dir / "strategies"
    strat_dir.mkdir(parents=True, exist_ok=True)
    _copy_seed_if_needed(out_dir)

    state_path = strat_dir / "us_allweather_state.json"
    state = _load_json(state_path)
    hist = history or fetch_universe_history(_universe(cfg), now_utc=now)

    if state is None or not state.get("initialized"):
        state = initialize_live_book(hist, cfg, now)
        action = "initialized"
    else:
        before_eq = float(state.get("equity_usd") or 0.0)
        before_init = float(state.get("initial_capital_usd") or 0.0)
        if abs(before_init - float(cfg["initial_capital_usd"])) > 1e-9:
            raise RuntimeError("既有帳本啟動資金與設定不符，拒絕覆蓋")
        state = step_to_latest(state, hist, cfg, now)
        action = "updated"
        # Guard: never reset to initial capital after the book has moved.
        if before_eq > 0 and abs(float(state["initial_capital_usd"]) - before_init) > 1e-9:
            raise RuntimeError("偵測到啟動資金被改寫，已中止")

    err = verify_accounting(state)
    ledger = build_us_allweather_ledger(state, cfg, now)
    write_json_atomic(state_path, state)
    write_json_atomic(strat_dir / "us_allweather_dual.json", ledger)

    dash = _load_json(out_dir / "v2_dashboard.json")
    if dash:
        crypto = build_crypto_v2_ledger(dash)
        write_json_atomic(strat_dir / "crypto_v2_dual.json", crypto)
    from src.strategy_desk.new_books_runner import rebuild_strategy_index

    # Keep the original two books, and never drop the newer Strategy Zone ledgers from the index.
    index = rebuild_strategy_index(out_dir, now)

    if write_seed:
        SEED_DIR.mkdir(parents=True, exist_ok=True)
        write_json_atomic(SEED_DIR / "us_allweather_state.json", state)
        write_json_atomic(SEED_DIR / "us_allweather_dual.json", ledger)
        write_json_atomic(SEED_DIR / "index.json", index)
        if dash:
            write_json_atomic(SEED_DIR / "crypto_v2_dual.json", build_crypto_v2_ledger(dash))
            rebuild_strategy_index(out_dir, now)
            write_json_atomic(SEED_DIR / "index.json", _load_json(strat_dir / "index.json") or index)

    return {
        "action": action,
        "equity_usd": ledger["equity_usd"],
        "initial_capital_usd": ledger["initial_capital_usd"],
        "n_positions": ledger["n_positions"],
        "last_bar_date": ledger["last_bar_date"],
        "accounting_err": err,
        "ledger": ledger,
        "state": state,
    }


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
    }


def main() -> None:
    parser = argparse.ArgumentParser(description="Update Signal Desk strategy zone ledgers")
    parser.add_argument("--out-dir", type=Path, required=True, help="data branch directory")
    parser.add_argument("--config", type=Path, default=None)
    parser.add_argument("--write-seed", action="store_true", help="also write repo data/strategies seed files")
    args = parser.parse_args()
    res = run_update(args.out_dir, config_path=args.config, write_seed=args.write_seed)
    print(
        f"[策略專區] {res['action']} last_bar={res['last_bar_date']} "
        f"equity=${res['equity_usd']:,.2f} / start=${res['initial_capital_usd']:,.2f} "
        f"positions={res['n_positions']} identity_err={res['accounting_err']:.3e}"
    )


if __name__ == "__main__":
    main()
