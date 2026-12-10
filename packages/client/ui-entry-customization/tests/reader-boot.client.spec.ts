// @vitest-environment jsdom
/** A page whose Peer may not list plugin bundles still boots, and the More menus keep their other rows. */
import { expect } from 'vitest'
import { createClientTest, webApp } from '@deepseek-ai/dsh-client-test-runtime/src/assembly/index.ts'

const withoutPluginManager = createClientTest({ roster: webApp }, { access: action => action !== 'pluginManager/listBundles' })

withoutPluginManager('boots the shipped Web client without the Plugins page navigation', async ({ start }) => {
  const c = await start()
  expect(c.ctx.get('pluginNavigation')).toBeUndefined()
  // fork(sidebar-models): the sidebar seat stays empty (its More button is
  // gone); the conversation Views menu keeps the plugin's rows.
  expect(c.ctx.slots.entries('sidebar.panellist.actions')).toEqual([])
  expect(c.ctx.slots.entries('conversation.session.header.views.actions').map(entry => entry.options.id))
    .toContain('entry-customization')
}, 60_000)
