import { lazy, Suspense, useEffect, useState } from 'react'
import { NavLink, Link, Outlet, useLocation } from 'react-router-dom'
import { List, X } from '@phosphor-icons/react'
import { BOARD_ADDRESS, CHAIN, GATES, IS_MAINNET, MEMBERS, SIBLING_SITE } from '../config'
import { ExplorerLink } from './ExplorerLink'
import { InterfoldSymbol, InterfoldWordmark } from './InterfoldMark'

// The wallet stack is for creators and for voters on a voter list, so it loads with those pages.
const WalletProvider = lazy(() => import('../lib/wallet'))
const ConnectButton = lazy(() => import('./ConnectButton').then((m) => ({ default: m.ConnectButton })))

export function Layout() {
  // Creating a poll (or claiming a failed poll's refund) uses a wallet, and so does a voter list; other voters need none.
  const { pathname } = useLocation()
  const creating = pathname === '/create'
  const usesWallet = creating || (MEMBERS !== undefined && pathname.startsWith('/list/')) || (GATES !== undefined && pathname.startsWith('/gated/'))
  // The nav collapses into a menu on narrow screens; on wide ones the `open` state is inert.
  const [menuOpen, setMenuOpen] = useState(false)
  useEffect(() => setMenuOpen(false), [pathname])
  useEffect(() => {
    if (!menuOpen) return
    const onKey = (e: KeyboardEvent) => e.key === 'Escape' && setMenuOpen(false)
    document.addEventListener('keydown', onKey)
    return () => document.removeEventListener('keydown', onKey)
  }, [menuOpen])
  const page = (
    <>
      {!IS_MAINNET && (
        <div className="testnet-bar" role="note">
          <div className="container">
            <strong>Testnet demo</strong> · Not for sensitive polling. <a href={SIBLING_SITE.url}>{SIBLING_SITE.label}</a>
          </div>
        </div>
      )}
      <header className="header">
        <div className="container">
          <Link to="/" className="brand" aria-label="CRISP Poll home">
            <InterfoldSymbol className="brand-symbol" />
            <InterfoldWordmark className="brand-wordmark" />
            <span className="brand-product">CRISP Poll</span>
          </Link>
          <nav id="site-nav" className={menuOpen ? 'nav open' : 'nav'} aria-label="Main">
            <NavLink to="/" end>
              Polls
            </NavLink>
            <NavLink to="/about">How it works</NavLink>
            <NavLink to="/faq">FAQ</NavLink>
            {!creating && pathname !== '/' && (
              <Link to="/create" className="btn secondary sm">
                New poll
              </Link>
            )}
          </nav>
          {usesWallet && <ConnectButton />}
          <button type="button" className="menu-btn" aria-expanded={menuOpen} aria-controls="site-nav" aria-label={menuOpen ? 'Close menu' : 'Open menu'} onClick={() => setMenuOpen((open) => !open)}>
            {menuOpen ? <X size={22} /> : <List size={22} />}
          </button>
        </div>
      </header>
      <main>
        <div className="container">
          <Outlet />
        </div>
      </main>
      <footer className="footer">
        <div className="container">
          <div className="footer-top">
            <InterfoldSymbol className="footer-symbol" />
            <div className="footer-groups">
              <div className="footer-group">
                <span className="footer-label">Built with</span>
                <a href="https://github.com/theinterfold/CRISP">CRISP</a>
                <a href="https://theinterfold.com">The Interfold</a>
                <a href="https://aztec.network">Aztec</a>
                <a href="https://zkpassport.id">ZKPassport</a>
              </div>
              <div className="footer-group">
                <span className="footer-label">Elsewhere</span>
                <a href="https://docs.theinterfold.com/CRISP/introduction">Documentation</a>
                <a href="https://www.theinterfold.com/participate">Contact</a>
                {IS_MAINNET && <a href={SIBLING_SITE.url}>{SIBLING_SITE.label}</a>}
              </div>
            </div>
          </div>
          <div className="footer-base">
            <span>{CHAIN.name}</span>
            <ExplorerLink chain="l1" kind="address" id={BOARD_ADDRESS} label={`board ${BOARD_ADDRESS.slice(0, 8)}…`} />
          </div>
        </div>
      </footer>
    </>
  )
  return usesWallet ? (
    <Suspense fallback={null}>
      <WalletProvider>{page}</WalletProvider>
    </Suspense>
  ) : (
    page
  )
}
