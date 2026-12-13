/** @vitest-environment jsdom
 * The tab title: artwork plus the localized label. */
import { cleanup, render, screen } from '@testing-library/react'
import { afterEach, describe, expect, it } from 'vitest'
import type { ComponentProps } from 'react'
import { AppsTitle } from '../src/client/AppsTitle.tsx'

afterEach(cleanup)

describe('the title', () => {
  it('renders the label', () => {
    const props = { useTabInfo: () => ({ tab: { id: 'tab', title: 'Apps' } }), label: () => 'Apps' } as object
    render(<AppsTitle {...(props as ComponentProps<typeof AppsTitle>)} />)
    expect(screen.getByText('Apps')).toBeTruthy()
  })
})
