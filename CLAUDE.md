no warnings, fix everything

## Adding a page

1. Add an entry in `content/content.json`, including its `preview` (the build fails without one)
2. Depending on the content, add a menu item and a project entry

## Link previews

Link-preview crawlers (Bluesky, Slack, iMessage, …) don't run JS, so they never see the SPA's content. The build writes a static HTML file per route with `og:` tags taken from the page's `preview`, plus a 1200×630 card image, and deploy uploads each one as the S3 objects for that URL, with and without a trailing slash.

- `preview.description`: required. One or two sentences, at most ~150 characters, in the page's language
- `preview.image`: a square icon. Projects and their privacy policies use the project icon; other pages leave it out to get the site logo (`site.image`)
- `preview.title`: only when the page title is too bare out of context ("Projects" → "Sharkfood Projects")
- After changing a preview, build and look at the card in `dist/<hash>/previews/`; cards are rendered by `scripts/link-previews.ts` with macOS `sips`
- Removing a page doesn't delete its S3 objects: delete both keys (`route` and `route/`) from the bucket by hand
