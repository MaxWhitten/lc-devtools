import { createRequire } from 'node:module'
import { loadEnvFiles } from '../../core-back/dist/index.js'

const nexusBackRequire = createRequire(new URL('../../nexus-back/package.json', import.meta.url))
const pg = nexusBackRequire('pg')

const { Pool } = pg

const SYSTEM_SCHEMAS = new Set(['information_schema'])

function quoteIdentifier(value) {
	return `"${String(value).replace(/"/g, '""')}"`
}

function assertSafeDatabaseUrl(databaseUrl) {
	if (!databaseUrl) {
		throw new Error('DATABASE_URL is required. Put it in nexus-back/.env or your shell env.')
	}

	const parsed = new URL(databaseUrl)
	const databaseName = parsed.pathname.replace(/^\//, '')

	if (!databaseName) {
		throw new Error('DATABASE_URL must include a database name.')
	}

	return {
		databaseUrl,
		databaseName,
		host: parsed.hostname,
		port: parsed.port || '5432',
		user: parsed.username,
	}
}

async function getUserSchemas(client) {
	const result = await client.query(`
		SELECT schema_name
		FROM information_schema.schemata
		WHERE schema_name NOT LIKE 'pg_%'
		  AND schema_name <> 'information_schema'
		ORDER BY schema_name
	`)

	return result.rows
		.map((row) => row.schema_name)
		.filter((schemaName) => schemaName && !SYSTEM_SCHEMAS.has(schemaName))
}

async function getUserTables(client) {
	const result = await client.query(`
		SELECT table_schema, table_name
		FROM information_schema.tables
		WHERE table_schema NOT LIKE 'pg_%'
		  AND table_schema <> 'information_schema'
		ORDER BY table_schema, table_name
	`)

	return result.rows.map((row) => ({
		schema: row.table_schema,
		table: row.table_name,
	}))
}

export async function createDatabaseService(config) {
	loadEnvFiles({
		cwd: config.nexusBackRoot,
		explicitFiles: ['.env'],
	})

	const database = assertSafeDatabaseUrl(process.env.DATABASE_URL?.trim())
	const pool = new Pool({
		connectionString: database.databaseUrl,
	})

	return {
		database,

		async inspect() {
			const client = await pool.connect()

			try {
				const schemas = await getUserSchemas(client)
				const tables = await getUserTables(client)

				return {
					database,
					schemas,
					tables,
				}
			} finally {
				client.release()
			}
		},

		async clearEverything() {
			const client = await pool.connect()

			try {
				await client.query('BEGIN')

				const beforeSchemas = await getUserSchemas(client)
				const beforeTables = await getUserTables(client)

				for (const schemaName of beforeSchemas) {
					await client.query(`DROP SCHEMA IF EXISTS ${quoteIdentifier(schemaName)} CASCADE`)
				}

				await client.query('CREATE SCHEMA IF NOT EXISTS public')
				await client.query('GRANT USAGE, CREATE ON SCHEMA public TO PUBLIC')

				await client.query('COMMIT')

				return {
					database,
					droppedSchemas: beforeSchemas,
					droppedTables: beforeTables,
				}
			} catch (error) {
				await client.query('ROLLBACK')
				throw error
			} finally {
				client.release()
			}
		},

		async close() {
			await pool.end()
		},
	}
}
