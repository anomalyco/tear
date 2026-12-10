"""Master deterministic fixture generator and --check verifier for pbt/spec/."""

from __future__ import annotations
import json
from pathlib import Path
import sys
from .char_table import build_char_table_dict, write_char_table_json
from .coverage import build_coverage_fixtures, write_coverage_fixtures
from .gen_generator_fixtures import build_generator_fixtures, write_generator_fixtures
from .gen_loop_fixtures import build_loop_fixtures, write_loop_fixtures
from .gen_prng_fixtures import build_prng_fixtures, write_prng_fixtures
from .gen_shrink_fixtures import build_shrinking_fixtures, write_shrink_fixtures
from .gen_targeting_fixtures import build_targeting_fixtures, write_targeting_fixtures
from .gen_token_fixtures import build_token_fixtures, write_token_fixtures


def main() -> int:
    spec_root = Path(__file__).resolve().parents[1]
    check_only = "--check" in sys.argv[1:]

    expected_files = {
        spec_root / "data" / "char_table.json": build_char_table_dict(),
        spec_root / "fixtures" / "prng" / "vectors.json": build_prng_fixtures(),
        spec_root / "fixtures" / "generators" / "core.json": build_generator_fixtures(),
        spec_root / "fixtures" / "tokens" / "vectors.json": build_token_fixtures(),
        spec_root / "fixtures" / "targeting" / "challenges.json": build_targeting_fixtures(),
        spec_root / "fixtures" / "shrinking" / "challenges.json": build_shrinking_fixtures(),
        spec_root / "fixtures" / "coverage" / "decisions.json": build_coverage_fixtures(),
        spec_root / "fixtures" / "loop" / "cases.json": build_loop_fixtures(),
    }

    if check_only:
        mismatches = []
        for path, obj in expected_files.items():
            rendered = json.dumps(obj, indent=2) + "\n"
            if not path.exists() or path.read_text(encoding="utf-8") != rendered:
                mismatches.append(str(path))
        if mismatches:
            print(f"Fixture drift detected in: {', '.join(mismatches)}", file=sys.stderr)
            return 1
        print(f"All {len(expected_files)} data/fixture files match reference generator deterministically.")
        return 0

    write_char_table_json(spec_root / "data" / "char_table.json")
    fx = spec_root / "fixtures"
    n_prng = write_prng_fixtures(fx / "prng")
    n_gen = write_generator_fixtures(fx / "generators")
    n_tok = write_token_fixtures(fx / "tokens")
    n_targ = write_targeting_fixtures(fx / "targeting")
    n_sh = write_shrink_fixtures(fx / "shrinking")
    n_cov = write_coverage_fixtures(fx / "coverage")
    n_loop = write_loop_fixtures(fx / "loop")
    print(
        f"Generated fixtures: prng={n_prng}, generators={n_gen}, tokens={n_tok}, "
        f"targeting={n_targ}, shrinking={n_sh}, coverage={n_cov}, loop={n_loop} "
        f"(checked by each language's tests)"
    )
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
