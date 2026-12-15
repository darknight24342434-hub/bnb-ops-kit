# Knowledge Base Template (範例民宿知識庫正本結構)

This directory defines the canonical knowledge-base layout for **Example B&B (範例民宿)**.
Replace the sample content with your own property policies before enabling AI drafting.

## Precedence Order (裁決優先序，衝突時上層勝)

When two files disagree, the higher-ranked file always wins:

1. `02_rate_card.md` — Official rate card (房價數字唯一正本)
2. `01_operating_rules.md` — Confirmed operating policies (現行營運規則)
3. `03_payment_rules.md` — Deposit and bank-transfer verification policy (匯款確認前置規則)
4. `05_faq_template.md` — Standard Q&A library (標準問答庫)
5. `04_tone_and_media.md` & `00_core_rules.md` — Voice, media replies, and safety guardrails (口吻、圖片與五紅線)

## Fingerprint Check

Verify that your local canonical file and any deployed copy stay identical:

```bash
python knowledge/check_fingerprints.py knowledge/05_faq_template.md /path/to/deployed_copy.md
```
