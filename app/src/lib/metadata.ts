// Shared by the browser and the /api/pin function, so it must not import the app's config.

/** CRISP's limit (`CRISPProgram.MAX_VOTE_OPTIONS`). */
export const MAX_OPTIONS = 10

export const LIMITS = { title: 160, organisation: 80, description: 4000, option: 80 } as const

/** What a poll publishes off-chain. The on-chain E3 fixes how many options a ballot has. */
export type PollMetadata = {
  schema: 'crisp-signal/poll@1'
  title: string
  description: string
  organisation: string
  options: string[]
}

const isText = (value: unknown, max: number): value is string => typeof value === 'string' && value.length <= max

/** Accepts exactly a CRISP Signal poll document within the form's limits; anything else throws. */
export function parseMetadata(value: unknown): PollMetadata {
  if (
    typeof value === 'object' &&
    value !== null &&
    'schema' in value &&
    value.schema === 'crisp-signal/poll@1' &&
    'title' in value &&
    isText(value.title, LIMITS.title) &&
    value.title.trim() !== '' &&
    'description' in value &&
    isText(value.description, LIMITS.description) &&
    'organisation' in value &&
    isText(value.organisation, LIMITS.organisation) &&
    'options' in value &&
    Array.isArray(value.options) &&
    value.options.length >= 2 &&
    value.options.length <= MAX_OPTIONS &&
    value.options.every((o: unknown) => isText(o, LIMITS.option) && o.trim() !== '')
  ) {
    return {
      schema: value.schema,
      title: value.title,
      description: value.description,
      organisation: value.organisation,
      options: value.options,
    }
  }
  throw new Error('Not a CRISP Signal poll document.')
}

/** The bytes a poll document is published as: the fields in a fixed order, no whitespace. Its CID (`lib/cid.ts`) is what the board stores. */
export const canonicalMetadataJson = (metadata: PollMetadata): string => JSON.stringify(parseMetadata(metadata))

/**
 * Why a poll's option labels cannot be relied on, or undefined when they can: voting waits for it. A ballot is only an option's index,
 * so the labels must be the ones of the poll's CID (checked when they were fetched, `lib/ipfs.ts`), one per option (an index beyond the
 * count encodes as an all-zero vote).
 */
export function labelsProblemOf(metadata: { data?: PollMetadata; error?: unknown }, numOptions: number): string | undefined {
  if (metadata.data) {
    return metadata.data.options.length === numOptions
      ? undefined
      : `Voting is paused: the poll's details list ${metadata.data.options.length} options but the ballot has ${numOptions}.`
  }
  return metadata.error
    ? "Voting is paused: the poll's option labels could not be loaded and checked against the poll's CID, so a choice could not be shown as the voter means it."
    : "Checking the poll's option labels…"
}
