import { describe, it, expect, afterEach } from 'vitest'
import { render, screen, waitFor, fireEvent } from '@testing-library/react'
import { MemoryRouter } from 'react-router'
import AccountPage from '../src/pages/AccountPage'
import { TributaryProvider, createTestTributaryClient } from 'scribe-react-common/src/context/tributaryContext'

/** Fake StorageManager that tracks persistence like a browser would. */
class FakeStorageManager {
  persistCalls = 0
  constructor(private isPersisted: boolean, private grant: boolean) {}
  async estimate() {
    return { usage: 1024, quota: 1024 * 1024 }
  }
  async persisted() {
    return this.isPersisted
  }
  async persist() {
    this.persistCalls++
    if (this.grant) this.isPersisted = true
    return this.isPersisted
  }
}

function installStorage(storage: FakeStorageManager | undefined) {
  Object.defineProperty(navigator, 'storage', { configurable: true, value: storage })
}

function installPermissionState(state: 'granted' | 'denied' | 'prompt' | undefined) {
  Object.defineProperty(navigator, 'permissions', {
    configurable: true,
    value: state ? { query: async () => ({ state }) } : undefined,
  })
}

function renderAccountPage() {
  const { client, server } = createTestTributaryClient()
  render(
    <MemoryRouter>
      <TributaryProvider client={client} server={server}>
        <AccountPage />
      </TributaryProvider>
    </MemoryRouter>
  )
}

describe('AccountPage storage persistence status', () => {
  afterEach(() => {
    installStorage(undefined)
    installPermissionState(undefined)
  })

  it('shows that persistent storage is authorized', async () => {
    installStorage(new FakeStorageManager(true, true))
    renderAccountPage()

    expect(await screen.findByText('Persistent storage authorized')).toBeInTheDocument()
    expect(screen.getByText('1.0 KB')).toBeInTheDocument()
    expect(screen.queryByRole('button', { name: 'Request persistent storage' })).not.toBeInTheDocument()
  })

  it('warns when storage is not persistent and lets the user request it', async () => {
    const storage = new FakeStorageManager(false, true)
    installStorage(storage)
    renderAccountPage()

    expect(await screen.findByText(/Storage is not persistent/)).toBeInTheDocument()
    // Viewing the page must not itself trigger a request
    expect(storage.persistCalls).toBe(0)

    fireEvent.click(screen.getByRole('button', { name: 'Request persistent storage' }))

    expect(await screen.findByText('Persistent storage authorized')).toBeInTheDocument()
    expect(storage.persistCalls).toBe(1)
    expect(screen.queryByText(/Storage is not persistent/)).not.toBeInTheDocument()
  })

  it('keeps the warning when the browser declines the request', async () => {
    const storage = new FakeStorageManager(false, false)
    installStorage(storage)
    renderAccountPage()

    fireEvent.click(await screen.findByRole('button', { name: 'Request persistent storage' }))

    await waitFor(() => expect(storage.persistCalls).toBe(1))
    await waitFor(() =>
      expect(screen.getByRole('button', { name: 'Request persistent storage' })).not.toBeDisabled()
    )
    expect(screen.getByText(/Storage is not persistent/)).toBeInTheDocument()
    // The tap must have a visible result even though nothing changed
    expect(await screen.findByText(/The browser declined the request without asking/)).toBeInTheDocument()
  })

  it('explains that the site permission is blocked when the browser reports it denied', async () => {
    installStorage(new FakeStorageManager(false, false))
    installPermissionState('denied')
    renderAccountPage()

    expect(screen.queryByRole('status')).not.toBeInTheDocument()
    fireEvent.click(await screen.findByRole('button', { name: 'Request persistent storage' }))

    expect(await screen.findByText(/Persistent storage is blocked for this site/)).toBeInTheDocument()
  })

  it('warns when the Storage API is unavailable', async () => {
    installStorage(undefined)
    renderAccountPage()

    expect(await screen.findByText(/Persistent storage is unavailable in this browser/)).toBeInTheDocument()
    expect(screen.getByText('Storage estimate unavailable')).toBeInTheDocument()
    expect(screen.queryByRole('button', { name: 'Request persistent storage' })).not.toBeInTheDocument()
  })
})
