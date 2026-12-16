// Content of the test account that is seeded into local and preview-branch
// databases. Edit this file, then run `npm run generate` in this package to
// rebuild supabase/seed.sql. A test fails if seed.sql is stale.
//
// These credentials are public (they are committed to the repository) and only
// ever exist in local and preview-branch databases. Never reuse them anywhere
// else.

export interface NoteFixture {
  /** Markdown body of the first version. The first `# heading` becomes the title. */
  body: string
  /** Bodies of later versions, oldest first. */
  laterVersions?: string[]
  /** Title of a sub-collection (from LibraryFixture.collections) to file the note in. */
  collection?: string
}

export interface LibraryFixture {
  name: string
  /** Sub-collections created under the library's root collection. */
  collections?: string[]
  notes: NoteFixture[]
}

export interface AccountFixture {
  /** Fixed Supabase auth user id, so rows can reference it. */
  userId: string
  /** Lowercase; it salts the key derivation (see tributary-client kdf.ts). */
  email: string
  password: string
  /** Title of the root collection of the home library. */
  homeName: string
  homeNotes: NoteFixture[]
  /** Libraries linked from the home library, each in its own stream. */
  libraries: LibraryFixture[]
}

export const PREVIEW_ACCOUNT: AccountFixture = {
  userId: '00000000-0000-4000-8000-00000000c0de',
  email: 'preview@tributary.test',
  password: 'tributary-preview',
  homeName: 'Home',
  homeNotes: [
    {
      body: '# Welcome to the preview\n\nThis account and everything in it comes from `supabase/preview-seed`. ' +
        'It exists only in local and preview-branch databases.\n\nSee [[Getting started]] in the Field Notes library.',
    },
  ],
  libraries: [
    {
      name: 'Field Notes',
      collections: ['Recipes', 'Travel'],
      notes: [
        {
          body: '# Getting started\n\nNotes are markdown. Link between them with wikilinks like [[Pancakes]].',
          laterVersions: [
            '# Getting started\n\nNotes are markdown. Link between them with wikilinks like [[Pancakes]].\n\n' +
              'Every edit is a new version, so this note has history.',
            '# Getting started\n\nNotes are markdown. Link between them with wikilinks like [[Pancakes]].\n\n' +
              'Every edit is a new version, so this note has history.\n\n- [ ] Try the version history view',
          ],
        },
        {
          collection: 'Recipes',
          body: '# Pancakes\n\n- 1 cup flour\n- 1 egg\n- 1 cup milk\n- pinch of salt\n\nWhisk, rest 10 minutes, fry.',
        },
        {
          collection: 'Recipes',
          body: '# Cold brew\n\n1:8 coarse coffee to water, 16 hours in the fridge, strain twice.',
        },
        {
          collection: 'Travel',
          body: '# Packing list\n\n- passport\n- charger\n- [[Cold brew]] concentrate (optional)',
        },
      ],
    },
    {
      name: 'Scratchpad',
      notes: [
        {
          body: '# Long note\n\n' + Array.from({ length: 40 }, (_, i) =>
            `## Section ${i + 1}\n\nParagraph ${i + 1} exists to make scrolling and search testable.`).join('\n\n'),
        },
        {
          body: '# Unicode check\n\nÜmlauts, emoji 🌊, CJK 支流, RTL עברית.',
        },
      ],
    },
  ],
}
