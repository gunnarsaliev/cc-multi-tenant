import { postgresAdapter } from '@payloadcms/db-postgres'
import { s3Storage } from '@payloadcms/storage-s3'
import { lexicalEditor } from '@payloadcms/richtext-lexical'
import path from 'path'
import { buildConfig } from 'payload'
import sharp from 'sharp'
import { fileURLToPath } from 'url'

import { Blog } from './collections/Blog'
import { BlogCategories } from './collections/BlogCategories'
import { composePlugin } from './ai/compose'
import { importExport } from './importExport'
import { reindexDocumentTask } from './jobs/reindexDocument'
import { expandAllCollections, withAllCollectionsField } from './mcp/allCollections'
import { semanticSearchTool, translatePostTool } from './mcp/tools'
import { searchEndpoint } from './search/endpoint'
import { addContentChunksTable } from './search/schema'
import { Media } from './collections/Media'
import { Pages } from './collections/Pages'
import { Tenants } from './collections/Tenants'
import Users from './collections/Users'
import { mcpPlugin, type MCPPluginConfig } from '@payloadcms/plugin-mcp'
import { multiTenantPlugin } from '@payloadcms/plugin-multi-tenant'
import { getAppUser } from './access/getAppUser'
import { isSuperAdmin } from './access/isSuperAdmin'
import type { Config } from './payload-types'
import { getUserTenantIDs } from './utilities/getUserTenantIDs'
import { seed } from './seed'

// Blog posts can be read, created and updated (updates are needed to assign categories), and
// blog categories can be read and created. Pages are read-only. Translations go through the
// translatePost tool, which only saves drafts.
const mcpCollections = {
  blog: { enabled: { create: true, find: true, update: true } },
  'blog-categories': { enabled: { create: true, find: true } },
  pages: { enabled: { find: true } },
} satisfies MCPPluginConfig['collections']

const filename = fileURLToPath(import.meta.url)
const dirname = path.dirname(filename)

// eslint-disable-next-line no-restricted-exports
export default buildConfig({
  admin: {
    components: {
      views: {
        assistant: {
          Component: '@/components/assistant/AssistantView#AssistantView',
          path: '/assistant',
        },
      },
    },
    user: 'users',
  },
  collections: [Pages, Blog, BlogCategories, Media, Users, Tenants],
  // db: mongooseAdapter({
  //   url: process.env.DATABASE_URL as string,
  // }),
  db: postgresAdapter({
    afterSchemaInit: [addContentChunksTable],
    migrationDir: path.resolve(dirname, 'migrations'),
    pool: {
      // pg 8 treats sslmode=prefer/require/verify-ca as verify-full and warns on every cold
      // start; pg 9 will downgrade them to libpq semantics. Pin verify-full explicitly.
      connectionString: process.env.POSTGRES_URL?.replace(
        /([?&])sslmode=(prefer|require|verify-ca)\b/,
        '$1sslmode=verify-full',
      ),
    },
    // The schema is managed by migrations in every environment. Dev-mode push would try to
    // drop or rewrite anything it does not recognise, including pgvector columns and indexes.
    push: false,
  }),
  jobs: {
    access: {
      // Logged-in users, or Vercel Cron presenting CRON_SECRET.
      run: ({ req }) => {
        if (getAppUser(req.user)) {
          return true
        }

        const secret = process.env.CRON_SECRET

        return Boolean(secret) && req.headers.get('authorization') === `Bearer ${secret}`
      },
    },
    // Vercel runs jobs through the cron in vercel.json; anywhere else, the server does it.
    autoRun: process.env.VERCEL ? undefined : [{ cron: '* * * * *', limit: 20, queue: 'default' }],
    tasks: [reindexDocumentTask],
  },
  localization: {
    defaultLocale: 'en',
    fallback: true,
    locales: [
      {
        code: 'en',
        fallbackLocale: 'bg',
        label: 'English',
      },
      {
        code: 'bg',
        fallbackLocale: 'en',
        label: 'Български',
      },
    ],
  },
  onInit: async (args) => {
    if (!process.env.SEED_DB) {
      return
    }

    // `pnpm dev` no longer wipes the database, so seed only an empty one.
    const { totalDocs } = await args.count({ collection: 'tenants' })

    if (totalDocs === 0) {
      await seed(args)
    }
  },
  editor: lexicalEditor({}),
  endpoints: [searchEndpoint],
  graphQL: {
    schemaOutputFile: path.resolve(dirname, 'generated-schema.graphql'),
  },
  secret: process.env.PAYLOAD_SECRET as string,
  sharp,
  typescript: {
    outputFile: path.resolve(dirname, 'payload-types.ts'),
  },
  plugins: [
    composePlugin,
    // CSV and JSON export for every collection, and import where it is safe (see importExport).
    importExport,
    mcpPlugin({
      collections: mcpCollections,
      mcp: {
        // Cast because the plugin's own copy of Zod 3 makes comparing the types too deep for tsc.
        tools: [semanticSearchTool, translatePostTool] as never,
      },
      // A key's "All collections" checkbox grants every operation listed in mcpCollections.
      overrideApiKeyCollection: withAllCollectionsField(mcpCollections),
      overrideAuth: async (_req, getDefaultMcpAccessSettings) =>
        expandAllCollections(await getDefaultMcpAccessSettings(), mcpCollections),
      userCollection: 'users',
    }),
    multiTenantPlugin<Config>({
      collections: {
        blog: {},
        'blog-categories': {},
        media: {},
        pages: {},
      },
      tenantField: {
        access: {
          read: () => true,
          update: ({ req }) => {
            if (isSuperAdmin(req.user)) {
              return true
            }
            return getUserTenantIDs(req.user).length > 0
          },
        },
      },
      tenantsArrayField: {
        includeDefaultField: false,
      },
      userHasAccessToAllTenants: (user) => isSuperAdmin(user),
    }),
    // Vercel functions have a read-only filesystem, so uploads go to Cloudflare R2 through its S3
    // API. Without R2_BUCKET (local dev) the plugin stays off and Media keeps writing to ./media.
    s3Storage({
      enabled: Boolean(process.env.R2_BUCKET),
      // exports and imports are the import/export plugin's file collections, so this plugin must
      // come after it in the list to see them.
      collections: { exports: true, imports: true, media: true },
      bucket: process.env.R2_BUCKET as string,
      // Uploads go through the server, which stores files flat (bucket/filename) but caps each file
      // at Vercel's 4.5 MB request limit. clientUploads would lift the cap, but it hard-codes a
      // random folder per upload (bucket/<uuid>/filename).
      config: {
        endpoint: process.env.R2_ENDPOINT, // https://<account-id>.r2.cloudflarestorage.com
        region: 'auto',
        forcePathStyle: true,
        credentials: {
          accessKeyId: process.env.R2_ACCESS_KEY_ID as string,
          secretAccessKey: process.env.R2_SECRET_ACCESS_KEY as string,
        },
        // R2 rejects the CRC checksums newer AWS SDKs add to every request by default.
        requestChecksumCalculation: 'WHEN_REQUIRED',
        responseChecksumValidation: 'WHEN_REQUIRED',
      },
    }),
  ],
})
