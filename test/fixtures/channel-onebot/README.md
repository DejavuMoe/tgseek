# Official OneBot v11 channel plugin (test fixture)

`plugin.json` and `bundle.mjs` are copied byte for byte from the official
marketplace repository [`DejavuMoe/tgseek-plugins`](https://github.com/DejavuMoe/tgseek-plugins)
(MIT License), branch `master` at commit `7e78fa3`:

| File | Source |
| --- | --- |
| `plugin.json` | `plugins/channel-onebot/plugin.json` |
| `bundle.mjs` | `dist/channel-onebot/3ba1e60670022da09333405c589f9fb5538fa0ceabde1cc7b89dcc85e83276be.mjs` |

`test/e2e-v040.test.ts` installs this bundle into a real tgseek process through
the Web Admin Console upload, so the end-to-end test runs on CI without the
`plugins/` submodule checked out. The test verifies the SHA-256 above.

To refresh it after the plugin changes, copy both files again from the
submodule's `master` and update the digest in the test and in this table.
