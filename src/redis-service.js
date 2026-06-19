import { createRequire } from 'node:module'

const authBackRequire = createRequire(new URL('../../auth-back/package.json', import.meta.url))
const { createClient } = authBackRequire('redis')

const CREATE_SESSION_PATTERN = 'registration:session:*'
const DEFAULT_REDIS_URL = 'redis://127.0.0.1:6379'

async function scanKeys(client, pattern) {
	const keys = []

	for await (const result of client.scanIterator({ MATCH: pattern, COUNT: 100 })) {
		if (Array.isArray(result)) {
			for (const key of result) {
				if (typeof key === 'string' && key.length > 0) {
					keys.push(key)
				}
			}
			continue
		}

		if (typeof result === 'string' && result.length > 0) {
			keys.push(result)
		}
	}

	return keys
}

export async function createRedisService() {
	const client = createClient({
		url: process.env.REDIS_URL?.trim() || DEFAULT_REDIS_URL,
	})

	await client.connect()

	return {
		async countCreateSessions() {
			const keys = await scanKeys(client, CREATE_SESSION_PATTERN)
			return keys.length
		},
		async clearCreateSessions() {
			const keys = await scanKeys(client, CREATE_SESSION_PATTERN)
			if (keys.length === 0) {
				return { deleted: 0 }
			}

			const deleted = await client.del(...keys)
			return { deleted }
		},
		async close() {
			if (client.isOpen) {
				await client.quit()
			}
		},
	}
}
