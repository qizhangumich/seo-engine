# Project 01 — Watches: project instruction

Scope: independent luxury watch retail (Franck Muller focus) for AE, SA, QA, KW, OM, BH in English and Arabic.
Configuration: `config.yaml` is the single source of truth for brand, domain, markets, KPIs, thresholds, lexicon, connectors and AI budget.

## Standing facts (baseline 2026-11-29, see docs/BASELINE-2026-11-29.md)

- Site: https://gulf-watch-vault.vercel.app (temporary host). Brand "Gulf Watch Vault" is provisional. No canonical domain chosen.
- The site is in preview mode: robots.txt disallows all crawling and every page is noindex. This is an owner decision, reported as the main acquisition blocker.
- The public catalog shows demo publications; inventory, completeness and image rights are not verified (`catalog.verified_inventory: false`). Supply fit therefore stays `unknown` and opportunity scores stay null.
- Website repository: github.com/qizhangumich/luxury (public). Changes go there only as reviewed PRs; nothing confidential is copied into it.

## Rules specific to this project

- Primary conversion: qualified WhatsApp inquiry (definition in config is provisional until the owner confirms it).
- Distinguish manufacturer retail price, observed market price and offer price; record source, date and currency. Never publish supplier costs. Never advertise the 28% ratio without a substantiated comparison.
- Arabic must be natural, accurate and RTL; Arabic commercial copy requires owner approval.
- Country pages only when genuinely different (delivery, duties, currency, purchase requirements).
- Do not migrate domains or rename the brand without owner approval. Preferred path: choose the final domain, then launch indexable there directly (no migration needed while the vercel.app host is noindex). Otherwise follow the migration checklist in docs/DEPLOYMENT.md.

Agent instructions: `agents/*.md`.
