# Contributing to idk-subs

Contributions, Hebrew linguistic improvements, and pull requests are welcome!

## Local Development

1. Fork the repository and create a branch from main.
2. Run 
pm install and test locally with 
px wrangler dev.
3. Never commit Cloudflare Account IDs, API tokens, or personal wrangler.toml overrides.

## Areas & Guidelines

- **Hebrew Adaptation Rules (src/subedit.js):** Expand HEBREW_NO_BREAK_AFTER (סמיכות / construct states), HEBREW_BREAK_BEFORE_WORDS, or HI_DESCRIPTION_WORDS.
- **Subtitle Sources (src/sources.js):** Keep the strict sync scorer intact for keyless providers.
- **Prompt & Batching (src/translator.js):** Preserve line count alignment and SRT timing integrity.

## Before Opening a PR

Run the zero-dependency test suite (Node 18+):

`ash
node --test test/subedit.test.js
`
