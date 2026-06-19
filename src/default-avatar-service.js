import { readFile, writeFile } from 'node:fs/promises'
import { resolve } from 'node:path'
import { createRequire } from 'node:module'
import { Readable } from 'node:stream'
import {
	loadEnvFiles,
	generateUUIDv7,
} from '../../core-back/dist/index.js'
import { executeNexusDbOperation } from '../../core-back/dist/nexus/db.js'
import { createDatabase } from '../../auth-back/dist/infrastructure/database/index.js'

const authBackRequire = createRequire(
	new URL('../../auth-back/package.json', import.meta.url)
)
const sharp = authBackRequire('sharp')

const DEFAULT_AVATAR_OWNER_TYPE = 'service'
const DEFAULT_AVATAR_INTENT = 'default-avatar'
const DEFAULT_AVATAR_OUTPUT_MIME = 'image/png'
const DEFAULT_AVATAR_MAX_DIMENSION_PX = 512
const DEFAULT_AUTH_ENV_FILE = '.env.local'

async function createAuthDatabaseClient(config) {
	loadEnvFiles({
		cwd: config.nexusBackRoot,
		explicitFiles: ['.env'],
	})

	const { executeDbRequest } = await import('../../nexus-back/dist/db/db.nexus.js')

	return {
		db(operation) {
			return executeNexusDbOperation(
				async (path, body) => {
					if (path !== '/db') {
						throw new Error(`Unsupported local Nexus path: ${path}`)
					}

					return executeDbRequest(config.authServiceID, body)
				},
				operation
			)
		},
	}
}

async function createLocalBlobClient(config) {
	loadEnvFiles({
		cwd: config.nexusBackRoot,
		explicitFiles: ['.env'],
	})

	const [{ ensureBlobStoreReady, putObject, statObject, deleteObject }, { env }] =
		await Promise.all([
			import('../../nexus-back/dist/blob/client.js'),
			import('../../nexus-back/dist/config/env.js'),
		])

	await ensureBlobStoreReady()

	return {
		async putServiceBlob(props) {
			const objectKey = `${config.authServiceID}.${props.id}`
			await putObject(objectKey, Readable.from(props.body), {
				contentLength: props.body.length,
				contentType: props.contentType,
			})
			const stat = await statObject(objectKey)

			return {
				id: props.id,
				objectKey,
				driver: env.STORAGE_BACKEND,
				bucket: env.STORAGE_BACKEND === 'bucket' ? env.GARAGE_BUCKET : undefined,
				size: stat.size,
			}
		},
		async deleteServiceBlob(id) {
			await deleteObject(`${config.authServiceID}.${id}`).catch(() => null)
		},
	}
}

function stripInlineComment(value) {
	let quote = null

	for (let index = 0; index < value.length; index += 1) {
		const char = value[index]

		if ((char === '"' || char === "'") && value[index - 1] !== '\\') {
			if (quote === char) {
				quote = null
				continue
			}

			if (!quote) {
				quote = char
			}
		}

		if (char === '#' && !quote) {
			return value.slice(0, index).trim()
		}
	}

	return value.trim()
}

function unwrapEnvValue(value) {
	const cleaned = stripInlineComment(value)

	if (
		(cleaned.startsWith('"') && cleaned.endsWith('"')) ||
		(cleaned.startsWith("'") && cleaned.endsWith("'"))
	) {
		return cleaned.slice(1, -1)
	}

	return cleaned
}

function parseEnvValue(text, key) {
	for (const rawLine of text.split(/\r?\n/u)) {
		const line = rawLine.trim()
		if (!line || line.startsWith('#')) continue

		const normalized = line.startsWith('export ')
			? line.slice('export '.length).trim()
			: line
		const equalsIndex = normalized.indexOf('=')
		if (equalsIndex === -1) continue

		const candidateKey = normalized.slice(0, equalsIndex).trim()
		if (candidateKey !== key) continue

		return unwrapEnvValue(normalized.slice(equalsIndex + 1))
	}

	return ''
}

function upsertEnvValue(text, key, value) {
	const lines = text.length > 0 ? text.split(/\r?\n/u) : []
	let replaced = false
	const updated = lines.map((line) => {
		const trimmed = line.trim()
		if (!trimmed || trimmed.startsWith('#')) return line

		const normalized = trimmed.startsWith('export ')
			? trimmed.slice('export '.length).trim()
			: trimmed
		const equalsIndex = normalized.indexOf('=')
		if (equalsIndex === -1) return line

		const candidateKey = normalized.slice(0, equalsIndex).trim()
		if (candidateKey !== key) return line

		replaced = true
		return `${key}=${value}`
	})

	if (!replaced) {
		if (updated.length > 0 && updated[updated.length - 1] !== '') {
			updated.push('')
		}
		updated.push(`${key}=${value}`)
	}

	return `${updated.join('\n')}\n`
}

async function readEnvFile(path) {
	try {
		return await readFile(path, 'utf8')
	} catch (error) {
		if (error && typeof error === 'object' && error.code === 'ENOENT') {
			return ''
		}

		throw error
	}
}

async function processAvatarImage(path) {
	const fileBuffer = await readFile(path)

	try {
		return await sharp(fileBuffer)
			.rotate()
			.resize(DEFAULT_AVATAR_MAX_DIMENSION_PX, DEFAULT_AVATAR_MAX_DIMENSION_PX, {
				fit: 'cover',
				position: 'centre',
			})
			.png()
			.toBuffer()
	} catch {
		throw new Error('Avatar image could not be processed.')
	}
}

function resolveAuthEnvPath(config) {
	if (config.authEnvFile) {
		return resolve(config.authBackRoot, config.authEnvFile)
	}

	return resolve(config.authBackRoot, DEFAULT_AUTH_ENV_FILE)
}

async function inspectAuthEnv(config, authEnvPath) {
	const primaryEnvText = await readEnvFile(authEnvPath)
	const primaryValue = parseEnvValue(primaryEnvText, 'DEFAULT_AVATAR_REFERENCE_ID')

	if (primaryValue) {
		return {
			authEnvPath,
			defaultAvatarReferenceID: primaryValue,
		}
	}

	const fallbackEnvPath = resolve(config.authBackRoot, '.env')
	if (fallbackEnvPath === authEnvPath) {
		return {
			authEnvPath,
			defaultAvatarReferenceID: '',
		}
	}

	const fallbackEnvText = await readEnvFile(fallbackEnvPath)
	return {
		authEnvPath,
		defaultAvatarReferenceID: parseEnvValue(
			fallbackEnvText,
			'DEFAULT_AVATAR_REFERENCE_ID'
		),
	}
}

export async function createDefaultAvatarService(config) {
	const dbClient = await createAuthDatabaseClient(config)
	const database = createDatabase(dbClient)
	const blobClient = await createLocalBlobClient(config)
	const authEnvPath = resolveAuthEnvPath(config)

	return {
		authEnvPath,
		async inspect() {
			return inspectAuthEnv(config, authEnvPath)
		},
		async setDefaultAvatar(imagePath) {
			const resolvedImagePath = resolve(process.cwd(), imagePath)
			const avatarBuffer = await processAvatarImage(resolvedImagePath)
			const previous = await this.inspect()
			const mediaID = generateUUIDv7()

			const uploadedBlob = await blobClient.putServiceBlob({
				id: mediaID,
				body: avatarBuffer,
				contentType: DEFAULT_AVATAR_OUTPUT_MIME,
			})

			const mediaObject = await database.insertMediaObject({
				id: mediaID,
				driver: uploadedBlob.driver,
				bucket: uploadedBlob.bucket ?? null,
				objectKey: uploadedBlob.objectKey,
				bytes: uploadedBlob.size,
				mime: DEFAULT_AVATAR_OUTPUT_MIME,
				encAlg: 'none',
				nonce: Buffer.alloc(0),
				keyID: 'nexus-service-blob',
				expiresAt: null,
			})

			let avatarReference = null

			try {
				avatarReference = await database.insertMediaReference({
					mediaID: mediaObject.id,
					ownerType: DEFAULT_AVATAR_OWNER_TYPE,
					ownerID: config.authServiceID,
					intent: DEFAULT_AVATAR_INTENT,
				})

				const existingEnvText = await readEnvFile(authEnvPath)
				const updatedEnvText = upsertEnvValue(
					existingEnvText,
					'DEFAULT_AVATAR_REFERENCE_ID',
					avatarReference.id
				)

				await writeFile(authEnvPath, updatedEnvText, 'utf8')

				return {
					authEnvPath,
					imagePath: resolvedImagePath,
					previousDefaultAvatarReferenceID:
						previous.defaultAvatarReferenceID || null,
					avatarObject: mediaObject,
					avatarReference,
				}
			} catch (error) {
				if (avatarReference?.id) {
					await database.deleteMediaReferenceByID(avatarReference.id).catch(() => null)
				}
				await database.deleteMediaObjectByID(mediaObject.id).catch(() => null)
				await blobClient.deleteServiceBlob(mediaID).catch(() => null)
				throw error
			}
		},
	}
}
