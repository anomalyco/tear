# Internal docs

This folder is for people working **on** tear: how it's built, why it's built that way, and what's planned. It isn't user documentation.

**User documentation is the book:** [the tear book](../web/book/src/content/docs/) (not hosted yet; read it on GitHub) and verified by [`web/book/scripts/check-docs.sh`](../web/book/scripts/check-docs.sh).

| Where | What it holds |
|---|---|
| [`architecture/`](architecture/README.md) | How tear works inside today ([overview.md](architecture/overview.md)), the internal ABI spec ([pbt-bindings.md](architecture/pbt-bindings.md)), and frozen design history and research. |
| [`plans/`](plans/README.md) | Active plans, current status ([plans/STATUS.md](plans/STATUS.md)), finished plans ([plans/done/](plans/done/)), deferred ideas ([plans/unplanned/](plans/unplanned/README.md)), and review summaries ([plans/reviews/](plans/reviews/README.md)). |

Rules for this folder:

- **Don't duplicate the book.** Link to the page instead. Internal docs explain structure, reasons and decisions; the book explains use.
- **Records stay records.** `plans/done/` describes the past. Keep links valid, don't use them as a design source for new work, and don't commit worker task boards or session logs.
