import { describe, it, expect } from 'vitest'
import { render, screen, fireEvent } from '@testing-library/react'
import { UpgradeScreen } from '../src/components/UpgradeScreen'

const required = { protocol: 1, app: 1 }

describe('UpgradeScreen', () => {
  it('says the newer version is loading while the page reloads', () => {
    render(<UpgradeScreen state={{ kind: 'reloading', required }} onReload={() => {}} />)
    expect(screen.getByRole('heading', { name: /updating scribe/i })).toBeInTheDocument()
    expect(screen.queryByRole('button')).toBeNull()
  })

  it('asks the user to reload once automatic reloads have not helped, and never offers to clear data', () => {
    let reloads = 0
    render(<UpgradeScreen state={{ kind: 'stuck', required }} onReload={() => reloads++} />)
    expect(screen.getByRole('heading', { name: /scribe needs to update/i })).toBeInTheDocument()
    expect(screen.getByText(/your data is safe/i)).toBeInTheDocument()
    expect(screen.queryByText(/clear/i)).toBeNull()
    fireEvent.click(screen.getByRole('button', { name: /reload/i }))
    expect(reloads).toBe(1)
  })
})
