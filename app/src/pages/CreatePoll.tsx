import { useMemo, useState, type FormEvent } from 'react'
import { useNavigate } from 'react-router-dom'
import { useQuery, useQueryClient } from '@tanstack/react-query'
import { useAccount, useReadContracts, useWriteContract } from 'wagmi'
import { formatUnits, parseEventLogs, stringToHex, zeroAddress, type Address } from 'viem'
import { Plus, Trash } from '@phosphor-icons/react'
import { BOARD_ADDRESS, CHAIN, COMMITTEE_SIZES, COMPUTE_PROVIDER_PARAMS, cryptoConfigId, FAUCET_ADDRESS, FEE_TOKEN, GATES, INTERFOLD_ADDRESS, IS_MAINNET, MEMBERS, PARAM_SET } from '../config'
import { CountryPicker, MAX_COUNTRIES } from '../components/CountryPicker'
import { Notice } from '../components/PollBits'
import { ciphernodeRegistryAbi, crispAztecProgramAbi, crispSignalAztecAbi, crispSignalGatedAbi, crispSignalMembersAbi, erc20Abi, faucetAbi, interfoldAbi } from '../lib/abi'
import { errorMessage, formatDuration, OPTION_COLORS } from '../lib/format'
import { DurationInput } from '../components/DurationInput'
import { CustomList, SessionGate } from '../components/SessionGate'
import { loadDeployment, loadPassportSdk } from '../lib/aztec'
import { gatesConfig, idAndListGates } from '../lib/gates'
import { uploadMetadata, uploadVoterList } from '../lib/ipfs'
import { censusOf, membersConfig, type VoterList } from '../lib/members'
import { MAX_OPTIONS, type PollMetadata } from '../lib/metadata'
import { loadPilotDeployment, pilotClient, type PilotPath } from '../lib/pilot'
import { useSessionNodes, votersOf, type Gate, type Voters } from '../lib/sessionNodes'
import { NationalityMode, useBoardAllowsMockDocuments } from '../lib/polls'
import { publicClient } from '../lib/chain'
import { MAX_LIST_SIZE } from '../lib/voterList'

const MINUTE = 60
const HOUR = 3600
const DAY = 86400
/** Voting shorter than this leaves no time to prove and submit a ballot. */
const MIN_DURATION = 5 * MINUTE
/** What follows the close of voting before results: Aztec's epoch proof, the root's trip to Ethereum, the compute, the decryption. */
const RESULT_DELAY = '1–3 hours'
/** Time between filling in the form and the transaction landing, kept free under the network's cap. */
const SUBMIT_SLACK = 10 * MINUTE
/**
 * The form's first "Voting opens in". Mainnet's committee needs up to 25,800 s (7.2 h) to publish the key (3600 s randomness + 600 s
 * sortition + 21,600 s DKG) and the program refuses an earlier start; the Sepolia committee needs under an hour.
 */
const DEFAULT_START_DELAY = IS_MAINNET ? 8 * HOUR : 60 * MINUTE
/** `CRISPRemoteProgram` caps the age rule here. */
const MAX_AGE = 99
/** Mock ZKPassport documents carry this nationality. */
const MOCK_NATIONALITY = 'ZKR'

const COMMITTEES = [
  { value: 0, label: 'Minimum', hint: 'Smallest committee, lowest fee.' },
  { value: 1, label: 'Micro', hint: 'More ciphernodes must collude to decrypt early.' },
  { value: 2, label: 'Small', hint: 'The production committee: 19 ciphernodes.' },
].filter((c) => COMMITTEE_SIZES.includes(c.value))
/** Covers the quote moving between the preview and the transaction (time passes, the window shrinks). */
const FEE_SLACK_BPS = 200n

/**
 * Who may vote: people with a document (ZKPassport), the addresses of a list (testnet pilot, `lib/members.ts`), or people who have both
 * (testnet pilot, `lib/gates.ts`). Each has a board of its own.
 */
type Audience = 'documents' | 'list' | 'both'

const AUDIENCES: { value: Audience; label: string; offered: boolean; hint?: string }[] = [
  { value: 'documents', label: 'People with an ID', offered: true },
  {
    value: 'list',
    label: 'Voter list',
    offered: MEMBERS !== undefined,
    hint: 'Pilot. Each Ethereum address on the list votes with a signature of its wallet, and the ballot is cast on Aztec. Choices are secret, but anyone can see which addresses have a ballot. Contract wallets, such as a Safe, cannot vote.',
  },
  {
    value: 'both',
    label: 'Both',
    offered: GATES !== undefined,
    hint: 'Pilot. Voters register once, with an ID and with a wallet on the list, and then vote. One vote per document and per address. Choices are secret, but anyone can see which addresses registered. Contract wallets, such as a Safe, cannot register.',
  },
]
const OFFERED = AUDIENCES.filter((a) => a.offered)

/** Where the addresses of a voter list come from: Session's node operators and stakers, or whatever the creator pastes. */
type ListSource = 'session' | 'custom'
/** No group of Session's: only the pasted addresses. */
const NO_GROUPS: Gate = { operators: false, minNodes: 1, perNode: false, contributors: false, minStake: 0, nodes: '', extra: '' }

/** A voter list as published: what the boards keep of it, and its voter tree. */
type PublishedList = { cid: string; list: VoterList }

type Step = 'idle' | 'uploading' | 'committing' | 'listing' | 'approving' | 'creating' | 'opening'

const STEP_LABEL: Record<Step, string> = {
  idle: '',
  uploading: 'Publishing poll details to IPFS…',
  committing: 'Computing the commitment to the country list…',
  listing: 'Publishing the voter list to IPFS…',
  approving: 'Approve the fee token in your wallet…',
  creating: 'Confirm the poll in your wallet…',
  opening: 'Opening your poll…',
}

function inputWindow(startDelay: number, duration: number): [bigint, bigint] {
  const start = Math.floor(Date.now() / 1000) + startDelay
  return [BigInt(start), BigInt(start + duration)]
}

const when = (offsetSeconds: number) =>
  new Date(Date.now() + offsetSeconds * 1000).toLocaleString(undefined, {
    weekday: 'short',
    day: 'numeric',
    month: 'short',
    hour: '2-digit',
    minute: '2-digit',
  })

/**
 * What the board requests from: the E3 program it names and the token Interfold charges in, plus
 * the network's timing rules.
 * - `keyReservation`: the worst case from request to published committee key.
 * - `maxSpan`: the latest the window may close, counted from the request. Interfold rejects a round
 *   whose close plus the compute and decryption windows exceeds `maxDuration`.
 */
type Setup = {
  /** The board the poll is requested from, which pulls the fee. */
  board: Address
  program: Address
  feeToken: Address
  keyReservation: number
  maxSpan: number
  /** The program's shortest voting window (zero turns the key-deadline and length checks off). */
  minVotingDuration: number
  /** Interfold's compute window must cover this: the time Aztec needs to deliver the input root. */
  remoteFinalityWindow: number
  computeWindow: number
}

/** The pilots have a board, a program and an Ethereum endpoint of their own. */
async function loadSetup(audience: Audience): Promise<Setup> {
  const pilot = audience === 'documents' ? undefined : audience === 'list' ? membersConfig().board : gatesConfig().board
  const [board, client] = pilot ? [pilot, pilotClient] : [BOARD_ADDRESS, publicClient]
  const interfold = { address: INTERFOLD_ADDRESS, abi: interfoldAbi } as const
  // Both read the program from the board and its Aztec contract from the program. `loadDeployment` refuses either if it is not the one
  // this build is pinned to: before the creator approves or pays anything, so no one pays for a poll this build would not open.
  const [{ program }, feeToken, timeouts, maxDuration, registry] = await Promise.all([
    pilot ? loadPilotDeployment(pilot) : loadDeployment(),
    client.readContract({ ...interfold, functionName: 'feeToken' }),
    client.readContract({ ...interfold, functionName: 'getTimeoutConfig' }),
    client.readContract({ ...interfold, functionName: 'maxDuration' }),
    client.readContract({ ...interfold, functionName: 'ciphernodeRegistry' }),
  ])
  const [randomness, sortition, minVotingDuration, remoteFinalityWindow] = await Promise.all([
    client.readContract({ address: registry, abi: ciphernodeRegistryAbi, functionName: 'randomnessRequestTimeout' }),
    client.readContract({ address: registry, abi: ciphernodeRegistryAbi, functionName: 'sortitionSubmissionWindow' }),
    client.readContract({ address: program, abi: crispAztecProgramAbi, functionName: 'minVotingDuration' }),
    client.readContract({ address: program, abi: crispAztecProgramAbi, functionName: 'remoteFinalityWindow' }),
  ])
  // A pinned fee token is part of what the creator approves: never take another one from the Interfold.
  if (FEE_TOKEN && feeToken.toLowerCase() !== FEE_TOKEN.toLowerCase()) {
    throw new Error(`The Interfold charges in ${feeToken}, but this app expects ${FEE_TOKEN}.`)
  }
  return {
    board,
    program,
    feeToken,
    keyReservation: Number(randomness + sortition + timeouts.dkgWindow),
    maxSpan: Number(maxDuration - timeouts.computeWindow - timeouts.decryptionWindow),
    minVotingDuration: Number(minVotingDuration),
    remoteFinalityWindow: Number(remoteFinalityWindow),
    computeWindow: Number(timeouts.computeWindow),
  }
}

async function quote({ program, feeToken }: Setup, committeeSize: number, window: [bigint, bigint]) {
  return publicClient.readContract({
    address: INTERFOLD_ADDRESS,
    abi: interfoldAbi,
    functionName: 'getE3Quote',
    args: [
      {
        committeeSize,
        inputWindow: window,
        e3Program: program,
        paramSet: PARAM_SET,
        computeProviderParams: '0x',
        customParams: '0x',
        expectedFeeToken: feeToken,
        expectedCryptoConfigId: cryptoConfigId(PARAM_SET, committeeSize),
        maxFee: 0n,
      },
    ],
  })
}

export function CreatePollPage() {
  const navigate = useNavigate()
  const queryClient = useQueryClient()
  const { address, chainId } = useAccount()
  const { writeContractAsync } = useWriteContract()

  const [title, setTitle] = useState('')
  const [organisation, setOrganisation] = useState('')
  const [description, setDescription] = useState('')
  const [options, setOptions] = useState(['Yes', 'No'])
  const [startDelay, setStartDelay] = useState(DEFAULT_START_DELAY)
  const [duration, setDuration] = useState(DAY)
  const [committeeSize, setCommitteeSize] = useState(COMMITTEES[0].value)

  const [minAge, setMinAge] = useState(18)
  const [nationalityMode, setNationalityMode] = useState<NationalityMode>(NationalityMode.None)
  const [countries, setCountries] = useState<string[]>([])
  // Offered (and on by default) only when the board says it accepts mock documents.
  const boardAllowsMock = useBoardAllowsMockDocuments()
  const [wantMockDocuments, setWantMockDocuments] = useState(true)
  const allowMockDocuments = boardAllowsMock && wantMockDocuments

  const [audience, setAudience] = useState<Audience>('documents')
  const usesList = audience !== 'documents'
  const usesId = audience !== 'list'
  const [gate, setGate] = useState<Gate>({ operators: true, minNodes: 1, perNode: false, contributors: false, minStake: 0, nodes: '', extra: '' })
  const [listSource, setListSource] = useState<ListSource>('session')
  const [customList, setCustomList] = useState('')
  const sessionNodes = useSessionNodes(usesList)
  const voters = useMemo(
    () => (sessionNodes.data ? votersOf(sessionNodes.data, listSource === 'session' ? { ...gate, perNode: gate.perNode && !usesId } : { ...NO_GROUPS, extra: customList }) : undefined),
    [sessionNodes.data, listSource, gate, customList, usesId],
  )
  // A list this page has already published, so a retry of a failed step does not publish it again.
  const [published, setPublished] = useState<PublishedList>()

  const [step, setStep] = useState<Step>('idle')
  const [error, setError] = useState<string>()
  const [metadataCid, setMetadataCid] = useState<{ cid: string; json: string }>()

  const setupRead = useQuery({ queryKey: ['setup', audience], queryFn: () => loadSetup(audience), staleTime: Infinity })
  const setup = setupRead.data
  const feeToken = setup?.feeToken
  // wagmi also lists mainnet (for ConnectKit's ENS lookups), so reads name the chain explicitly.
  const token = useReadContracts({
    contracts: [
      { chainId: CHAIN.id, address: feeToken ?? zeroAddress, abi: erc20Abi, functionName: 'symbol' },
      { chainId: CHAIN.id, address: feeToken ?? zeroAddress, abi: erc20Abi, functionName: 'decimals' },
      { chainId: CHAIN.id, address: feeToken ?? zeroAddress, abi: erc20Abi, functionName: 'balanceOf', args: [address ?? zeroAddress] },
    ],
    allowFailure: false,
    query: { enabled: Boolean(feeToken) },
  })
  const [symbol, decimals, balance] = token.data ?? []

  const fee = useQuery({
    queryKey: ['quote', committeeSize, startDelay, duration, setup],
    queryFn: () => quote(setup!, committeeSize, inputWindow(startDelay, duration)),
    enabled: Boolean(setup),
    refetchInterval: 30_000,
  })

  const amount = (v: bigint | undefined) => (v === undefined || decimals === undefined ? '…' : `${formatUnits(v, decimals)} ${symbol}`)

  const trimmedOptions = options.map((o) => o.trim())
  // The list the poll commits to; none when anyone may vote.
  const ruleCountries = nationalityMode === NationalityMode.None ? [] : countries
  const problems: string[] = []
  if (!title.trim()) problems.push('Give the poll a title.')
  if (trimmedOptions.some((o) => !o)) problems.push('Every option needs a label.')
  if (new Set(trimmedOptions).size !== trimmedOptions.length) problems.push('Options must be distinct.')
  if (usesList) {
    if (sessionNodes.error) problems.push(`Could not load the Session nodes: ${errorMessage(sessionNodes.error)}`)
    if (voters) {
      problems.push(...voters.problems)
      if (voters.members.length === 0) problems.push(listSource === 'session' ? 'Nobody can vote yet: choose a group or add an address.' : 'Nobody can vote yet: add an address.')
      if (voters.members.length > MAX_LIST_SIZE) problems.push(`A list holds up to ${MAX_LIST_SIZE.toLocaleString('en')} addresses.`)
    }
  }
  if (usesId && nationalityMode !== NationalityMode.None && countries.length === 0) {
    problems.push('Pick at least one country, or allow any nationality.')
  }
  if (usesId && nationalityMode === NationalityMode.In && allowMockDocuments && !countries.includes(MOCK_NATIONALITY)) {
    problems.push('Mock IDs carry the nationality ZKR: add "Zero Knowledge Republic" to the list, or turn off mock IDs.')
  }
  if (setup && setup.computeWindow < setup.remoteFinalityWindow) {
    problems.push("The network gives computation less time than Aztec needs to deliver a poll's input root, so polls cannot be created.")
  }
  const minDuration = Math.max(MIN_DURATION, setup?.minVotingDuration ?? 0)
  // The program refuses a window that opens before the worst-case key setup has run out; the transaction lands a little after this page.
  const earliestStart = setup && setup.minVotingDuration > 0 ? setup.keyReservation + SUBMIT_SLACK : 0
  const latestClose = setup ? setup.maxSpan - SUBMIT_SLACK : undefined
  const startProblem =
    startDelay < earliestStart
      ? `This start is too early: voting must open at least ${formatDuration(earliestStart)} from now, because the committee needs up to ${formatDuration(setup!.keyReservation)} to generate the poll's key.`
      : undefined
  const durationProblem =
    duration < minDuration
      ? `Voting must last at least ${formatDuration(minDuration)}.`
      : latestClose !== undefined && startDelay + duration > latestClose
        ? `The network caps a round: voting must close within ${formatDuration(latestClose)} of creating the poll.`
        : undefined
  for (const problem of [startProblem, durationProblem]) if (problem) problems.push(problem)

  const insufficient = fee.data !== undefined && balance !== undefined && balance < fee.data

  async function faucet() {
    if (!FAUCET_ADDRESS) return
    setError(undefined)
    try {
      const hash = await writeContractAsync({ address: FAUCET_ADDRESS, abi: faucetAbi, functionName: 'faucet' })
      await publicClient.waitForTransactionReceipt({ hash })
      await token.refetch()
    } catch (e) {
      setError(errorMessage(e))
    }
  }

  async function publishVoters({ members: addresses, votes }: Voters): Promise<PublishedList> {
    if (published?.list.members.join() === addresses.join() && published.list.votes?.join() === votes?.join()) return published
    setStep('listing')
    const publication = { list: await censusOf({ addresses, votes }), cid: await uploadVoterList({ addresses, votes }) }
    setPublished(publication)
    return publication
  }

  /** Requests the poll from a pilot's board, and opens its page. */
  async function createPilotPoll(path: PilotPath, simulate: () => Promise<{ request: Parameters<typeof writeContractAsync>[0] }>) {
    const { request } = await simulate()
    const receipt = await pilotClient.waitForTransactionReceipt({ hash: await writeContractAsync(request) })
    if (receipt.status !== 'success') throw new Error('The poll transaction reverted.')
    const [created] = parseEventLogs({ abi: path === 'list' ? crispSignalMembersAbi : crispSignalGatedAbi, eventName: 'PollCreated', logs: receipt.logs })
    setStep('opening')
    navigate(`/${path}/${created.args.pollId}`, { state: { created: true } })
  }

  async function submit(event: FormEvent) {
    event.preventDefault()
    if (!address || !setup || problems.length || (usesList && !voters)) return
    const { feeToken, board } = setup
    setError(undefined)
    try {
      const metadata: PollMetadata = {
        schema: 'crisp-signal/poll@1',
        title: title.trim(),
        description: description.trim(),
        organisation: organisation.trim(),
        options: trimmedOptions,
      }
      const json = JSON.stringify(metadata)
      let cid = metadataCid?.json === json ? metadataCid.cid : undefined
      if (!cid) {
        setStep('uploading')
        cid = await uploadMetadata(metadata)
        setMetadataCid({ cid, json })
      }

      // The Aztec contract verifies proofs against ZKPassport's commitment to the country list, which Ethereum cannot compute: the
      // creator supplies it, and voters' browsers recompute it from the list before they register.
      let nationalityCommitment = 0n
      if (audience === 'documents' && nationalityMode !== NationalityMode.None) {
        setStep('committing')
        nationalityCommitment = await (await loadPassportSdk()).nationalityCommitment(nationalityMode, ruleCountries)
      }

      const voterList = voters && usesList ? await publishVoters(voters) : undefined

      // Quote the exact window the transaction will request, then allow a little drift.
      const window = inputWindow(startDelay, duration)
      const current = await quote(setup, committeeSize, window)
      const maxFee = current + (current * FEE_SLACK_BPS) / 10_000n

      const allowance = await publicClient.readContract({
        address: feeToken,
        abi: erc20Abi,
        functionName: 'allowance',
        args: [address, board],
      })
      if (allowance < maxFee) {
        setStep('approving')
        const hash = await writeContractAsync({ address: feeToken, abi: erc20Abi, functionName: 'approve', args: [board, maxFee] })
        await publicClient.waitForTransactionReceipt({ hash })
      }

      setStep('creating')
      // What every board takes.
      const round = {
        metadataCid: cid,
        numOptions: BigInt(trimmedOptions.length),
        inputWindow: window,
        committeeSize,
        paramSet: PARAM_SET,
        computeProviderParams: stringToHex(COMPUTE_PROVIDER_PARAMS),
        expectedCryptoConfigId: cryptoConfigId(PARAM_SET, committeeSize),
        maxFee,
      } as const
      if (voterList) {
        const { cid: censusCid, list } = voterList
        const call = { account: address, address: board, functionName: 'createPoll' } as const
        if (usesId) {
          const gates = await idAndListGates({ minAge: BigInt(minAge), allowMockDocuments, nationalityMode, countries: ruleCountries }, list, censusCid)
          await createPilotPoll('gated', () => pilotClient.simulateContract({ ...call, abi: crispSignalGatedAbi, args: [{ ...round, gates }] }))
        } else {
          await createPilotPoll('list', () => pilotClient.simulateContract({ ...call, abi: crispSignalMembersAbi, args: [{ ...round, censusRoot: list.root, censusCid }] }))
        }
        return
      }
      const request = {
        ...round,
        minAge: BigInt(minAge),
        allowMockDocuments,
        nationalityMode,
        countries: ruleCountries,
        nationalityCommitment,
      } as const
      const { request: simulated } = await publicClient.simulateContract({
        account: address,
        address: BOARD_ADDRESS,
        abi: crispSignalAztecAbi,
        functionName: 'createPoll',
        args: [request],
      })
      const hash = await writeContractAsync(simulated)
      const receipt = await publicClient.waitForTransactionReceipt({ hash })
      if (receipt.status !== 'success') throw new Error('The poll transaction reverted.')
      const [created] = parseEventLogs({ abi: crispSignalAztecAbi, eventName: 'PollCreated', logs: receipt.logs })
      setStep('opening')
      await queryClient.invalidateQueries({ queryKey: ['polls'] })
      // The poll page offers its link to share: polls are unlisted, so voters find it only through the creator.
      navigate(`/poll/${created.args.pollId}`, { state: { created: true } })
    } catch (e) {
      setError(errorMessage(e))
      // Only here: the poll page takes a moment to load, and a button that came back meanwhile would publish the poll again.
      setStep('idle')
    }
  }

  const busy = step !== 'idle'
  const hint = OFFERED.find((a) => a.value === audience)?.hint
  const wrongChain = address && chainId !== CHAIN.id

  return (
    <form onSubmit={submit}>
      <header className="hero" style={{ paddingBottom: 32 }}>
        <h1>New poll</h1>
        <p>Ballots stay encrypted. Only the total is revealed.</p>
      </header>

      <div className="detail-grid">
        <div>
          <section className="card stack">
            <div className="card-title" style={{ marginBottom: 0 }}>
              <h2>Question</h2>
              <span className="eyebrow">Public on IPFS</span>
            </div>
            <div className="field">
              <label htmlFor="title">Title</label>
              <input id="title" className="input" maxLength={160} value={title} onChange={(e) => setTitle(e.target.value)} placeholder="Should the network adopt proposal 12?" />
            </div>
            <div className="field">
              <label htmlFor="org">Organisation</label>
              <input id="org" className="input" maxLength={80} value={organisation} onChange={(e) => setOrganisation(e.target.value)} placeholder="Optional" />
            </div>
            <div className="field">
              <label htmlFor="desc">Description</label>
              <textarea id="desc" className="textarea" maxLength={4000} value={description} onChange={(e) => setDescription(e.target.value)} placeholder="Context voters need before they answer." />
            </div>
            <div className="field">
              <span className="label">Options</span>
              <div className="stack" style={{ gap: 8 }}>
                {options.map((option, i) => (
                  <div className="option-input" key={i}>
                    <span className="swatch" style={{ background: OPTION_COLORS[i % OPTION_COLORS.length] }} />
                    <input className="input" maxLength={80} value={option} aria-label={`Option ${i + 1}`} onChange={(e) => setOptions(options.map((o, j) => (j === i ? e.target.value : o)))} />
                    <button type="button" className="btn ghost sm" disabled={options.length <= 2} onClick={() => setOptions(options.filter((_, j) => j !== i))} aria-label={`Remove option ${i + 1}`}>
                      <Trash size={16} />
                    </button>
                  </div>
                ))}
              </div>
              {options.length < MAX_OPTIONS && (
                <button type="button" className="btn secondary sm" style={{ alignSelf: 'flex-start' }} onClick={() => setOptions([...options, ''])}>
                  <Plus size={14} weight="bold" /> Add option
                </button>
              )}
              <span className="hint">2 to {MAX_OPTIONS} options. Each voter picks one.</span>
            </div>
          </section>

          <section className="card stack">
            <h2>Who can vote</h2>
            {OFFERED.length > 1 && (
              <div className="field">
                <div className="segmented">
                  {OFFERED.map(({ value, label }) => (
                    <button type="button" key={value} className={audience === value ? 'active' : ''} aria-pressed={audience === value} onClick={() => setAudience(value)}>
                      {label}
                    </button>
                  ))}
                </div>
                {hint && <span className="hint">{hint}</span>}
              </div>
            )}
            {usesList && (
              <>
                <div className="field">
                  <span className="label">Who is on the list</span>
                  <div className="segmented">
                    {(
                      [
                        ['session', 'Session community'],
                        ['custom', 'Custom list'],
                      ] as const
                    ).map(([value, label]) => (
                      <button type="button" key={value} className={listSource === value ? 'active' : ''} aria-pressed={listSource === value} onClick={() => setListSource(value)}>
                        {label}
                      </button>
                    ))}
                  </div>
                </div>
                {listSource === 'session' ? <SessionGate gate={gate} onChange={setGate} voters={voters} onePerPerson={usesId} /> : <CustomList value={customList} onChange={setCustomList} voters={voters} />}
              </>
            )}
            {usesId && (
              <>
                <div className="field">
                  <label htmlFor="age">Minimum age</label>
                  <div className="input-group">
                    <input
                      id="age"
                      className="input"
                      type="number"
                      min={0}
                      max={MAX_AGE}
                      value={minAge}
                      onChange={(e) => setMinAge(Math.max(0, Math.min(MAX_AGE, Number(e.target.value) || 0)))}
                      style={{ maxWidth: 120 }}
                    />
                    <span className="hint" style={{ alignSelf: 'center' }}>
                      {minAge === 0 ? 'No minimum age' : `Voters must be ${minAge} or older`}
                    </span>
                  </div>
                </div>
                <div className="field">
                  <span className="label">Nationality</span>
                  <div className="segmented" role="tablist">
                    {(
                      [
                        [NationalityMode.None, 'Any'],
                        [NationalityMode.In, 'Only these'],
                        [NationalityMode.Out, 'All except'],
                      ] as const
                    ).map(([value, label]) => (
                      <button type="button" key={value} className={nationalityMode === value ? 'active' : ''} onClick={() => setNationalityMode(value)}>
                        {label}
                      </button>
                    ))}
                  </div>
                  {nationalityMode !== NationalityMode.None && (
                    <>
                      <span className="hint">
                        {nationalityMode === NationalityMode.In ? 'Only nationals of these countries can vote.' : 'Nationals of these countries cannot vote.'} Up to {MAX_COUNTRIES}.
                      </span>
                      <CountryPicker value={countries} onChange={setCountries} />
                    </>
                  )}
                </div>
                {boardAllowsMock && (
                  <label className="toggle">
                    <input type="checkbox" checked={wantMockDocuments} onChange={(e) => setWantMockDocuments(e.target.checked)} />
                    <span>
                      <strong>Accept ZKPassport mock IDs</strong>
                      <span className="hint">Testing only: anyone can create one. Mock IDs are 18+ and nationality ZKR.</span>
                    </span>
                  </label>
                )}
              </>
            )}
          </section>
        </div>

        <div>
          <section className="card stack">
            <h2>Schedule</h2>
            <div className="field">
              <label htmlFor="start-days">Voting opens in</label>
              <DurationInput id="start" value={startDelay} onChange={setStartDelay} />
              <span className={startProblem ? 'hint error' : 'hint'}>
                {startProblem ??
                  (setup && startDelay < setup.keyReservation
                    ? `Opens ${when(startDelay)}. Key setup can take up to ${formatDuration(setup.keyReservation)}; voting starts once it is ready.`
                    : `Opens ${when(startDelay)}.`)}
              </span>
            </div>
            <div className="field">
              <label htmlFor="duration-days">Voting lasts</label>
              <DurationInput id="duration" value={duration} onChange={setDuration} />
              <span className={durationProblem ? 'hint error' : 'hint'}>
                {durationProblem ?? `Closes ${when(startDelay + duration)}.${latestClose !== undefined ? ` At most ${formatDuration(Math.max(0, latestClose - startDelay))} with this start.` : ''}`}
              </span>
            </div>
            <p className="meta">Results arrive {RESULT_DELAY} after voting closes.</p>
            <div className="field">
              <span className="label">Committee</span>
              <div className="segmented">
                {COMMITTEES.map((c) => (
                  <button type="button" key={c.value} className={committeeSize === c.value ? 'active' : ''} onClick={() => setCommitteeSize(c.value)}>
                    {c.label}
                  </button>
                ))}
              </div>
              <span className="hint">{COMMITTEES.find((c) => c.value === committeeSize)?.hint}</span>
            </div>
          </section>

          <section className="card stack">
            <div className="spread">
              <h2>Fee</h2>
              <span className="mono" style={{ fontSize: 18 }}>
                {fee.isPending ? '…' : fee.error ? '—' : amount(fee.data)}
              </span>
            </div>
            <p className="meta">Paid to the Interfold for the committee and compute. Partly refunded if the round fails.</p>
            {fee.error && <Notice tone="error">Could not quote the fee: {errorMessage(fee.error)}</Notice>}
            {setupRead.error && <Notice tone="error">Could not read the board: {errorMessage(setupRead.error)}</Notice>}
            {address && (
              <div className="stat-line">
                Your balance <strong>{amount(balance)}</strong>
              </div>
            )}
            {address && insufficient && (
              <Notice tone="warning">
                Not enough {symbol} for the fee.
                {FAUCET_ADDRESS && (
                  <>
                    {' '}
                    <button type="button" className="link-btn" onClick={faucet}>
                      Get test tokens from the faucet
                    </button>
                  </>
                )}
              </Notice>
            )}
            {!address && <Notice>Connect a wallet to create a poll.</Notice>}
            {wrongChain && <Notice tone="warning">Switch your wallet to {CHAIN.name}.</Notice>}
            {address && problems.length > 0 && (
              <Notice tone="warning">
                {problems.map((p) => (
                  <div key={p}>{p}</div>
                ))}
              </Notice>
            )}
            {error && <Notice tone="error">{error}</Notice>}
            <button type="submit" className="btn brand block" disabled={!address || Boolean(wrongChain) || busy || problems.length > 0 || insufficient || !fee.data || (usesList && !voters)}>
              {busy ? (
                <>
                  <span className="spinner" /> {STEP_LABEL[step]}
                </>
              ) : (
                'Publish poll'
              )}
            </button>
          </section>
        </div>
      </div>
    </form>
  )
}
