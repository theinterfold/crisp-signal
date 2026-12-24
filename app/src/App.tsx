import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { createBrowserRouter, RouterProvider } from 'react-router-dom'
import { Layout } from './components/Layout'
import { GATES, MEMBERS } from './config'
import { PollsPage } from './pages/Polls'

const queryClient = new QueryClient({ defaultOptions: { queries: { retry: 1, refetchOnWindowFocus: false } } })

// The poll list is the landing page; the others load when visited, and with them what only they use: the Aztec stack and bb.js for
// a poll, the wallet stack for creating one.
const router = createBrowserRouter([
  {
    element: <Layout />,
    children: [
      { path: '/', element: <PollsPage /> },
      { path: '/create', lazy: async () => ({ Component: (await import('./pages/CreatePoll')).CreatePollPage }) },
      { path: '/poll/:id', lazy: async () => ({ Component: (await import('./pages/PollPage')).PollPage }) },
      // The testnet pilots, voter-list polls and polls with gates: no such pages on mainnet.
      ...(import.meta.env.VITE_NETWORK !== 'mainnet' && MEMBERS ? [{ path: '/list/:id', lazy: async () => ({ Component: (await import('./pages/MembersPoll')).MembersPollPage }) }] : []),
      ...(import.meta.env.VITE_NETWORK !== 'mainnet' && GATES ? [{ path: '/gated/:id', lazy: async () => ({ Component: (await import('./pages/GatedPoll')).GatedPollPage }) }] : []),
      { path: '/about', lazy: async () => ({ Component: (await import('./pages/About')).AboutPage }) },
      { path: '/faq', lazy: async () => ({ Component: (await import('./pages/Faq')).FaqPage }) },
    ],
  },
])

export function App() {
  return (
    <QueryClientProvider client={queryClient}>
      <RouterProvider router={router} fallbackElement={null} />
    </QueryClientProvider>
  )
}
