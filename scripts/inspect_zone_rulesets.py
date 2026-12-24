#!/usr/bin/env python3
"""Print the cache-relevant parts of a Cloudflare zone rulesets response."""
import json
import sys


def main() -> int:
    data = json.load(open(sys.argv[1]))
    print("success", data.get("success"), "errors", data.get("errors"))
    for ruleset in data.get("result") or []:
        print("PHASE", ruleset.get("phase"), "NAME", ruleset.get("name"))
        for rule in ruleset.get("rules") or []:
            print("  RULE", rule.get("description"))
            print("    expr", json.dumps(rule.get("expression"), ensure_ascii=False)[:300])
            print("    action", json.dumps(rule.get("action"), ensure_ascii=False)[:120])
            print("    params", json.dumps(rule.get("action_parameters"), ensure_ascii=False)[:300])
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
