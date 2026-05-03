import { createHash, randomBytes } from 'node:crypto'
import { createRequire } from 'node:module'
import { loadEnvFiles, generateUUIDv7 } from '../../core-back/dist/index.js'
import { executeNexusDbOperation } from '../../core-back/dist/nexus/db.js'
import { createDatabase } from '../../auth-back/dist/shared/database.js'
import {
	deriveKeyEncryptionKey,
	encryptGCM,
	pack,
} from '../../auth-back/dist/shared/encryption.js'

const authBackRequire = createRequire(new URL('../../auth-back/package.json', import.meta.url))
const { hash: hashPassword } = authBackRequire('bcrypt')

const BCRYPT_ROUNDS = 12
const PASSWORD_MIN_LENGTH = 8
const USER_KEY_BYTES = 32
const KEY_DERIVATION_SALT_BYTES = 16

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

function validateUsername(username) {
	if (username.length === 0) return 'Username is required.'
	if (username.length < 3) return 'Username must be at least 3 characters.'
	return null
}

function validateEmail(email) {
	if (email.length === 0) return 'Email is required.'
	if (!email.includes('@')) return 'Email must look like an email address.'
	return null
}

function validatePassword(password) {
	if (password.length === 0) return 'Password is required.'
	if (password.length < PASSWORD_MIN_LENGTH) {
		return `Password must be at least ${PASSWORD_MIN_LENGTH} characters.`
	}
	return null
}

async function rollbackPlaceholderAvatar(dbClient, avatarReferenceId, avatarObjectId) {
	try {
		await dbClient.db({
			action: 'delete',
			table: 'media_references',
			where: [{ field: 'id', operator: 'equals', value: avatarReferenceId }],
		})
	} catch {}

	try {
		await dbClient.db({
			action: 'delete',
			table: 'media_objects',
			where: [{ field: 'id', operator: 'equals', value: avatarObjectId }],
		})
	} catch {}
}

async function createCredentialArtifacts(password) {
	const salt = randomBytes(KEY_DERIVATION_SALT_BYTES)
	const userKey = randomBytes(USER_KEY_BYTES)
	const { keyEncryptionKey } = await deriveKeyEncryptionKey(password, salt)

	return {
		encryptionKeyHash: createHash('sha256').update(userKey).digest('hex'),
		passwordEncryptedKey: pack(encryptGCM(keyEncryptionKey, userKey)),
		passwordEncryptedKeyEncryptionSalt: salt,
		hashedPassword: await hashPassword(password, BCRYPT_ROUNDS),
	}
}

export async function createUserService(config) {
	const dbClient = await createAuthDatabaseClient(config)
	const database = createDatabase(dbClient)

	return {
		validateUsername,
		validateEmail,
		validatePassword,
		async createUser(input) {
			const username = input.username.trim()
			const displayName = input.displayName.trim() || username
			const email = input.email.trim()
			const password = input.password

			const usernameError = validateUsername(username)
			if (usernameError) throw new Error(usernameError)

			const emailError = validateEmail(email)
			if (emailError) throw new Error(emailError)

			const passwordError = validatePassword(password)
			if (passwordError) throw new Error(passwordError)

			const available = await database.usernameAvailable(username)
			if (!available) {
				throw new Error(`Username "${username}" is already taken.`)
			}

			const userId = generateUUIDv7()
			const avatarObject = await database.insertMediaObject({
				driver: 'fs',
				objectKey: `devtools/placeholders/avatar/${userId}`,
				bytes: 0,
				mime: 'application/octet-stream',
				encAlg: 'none',
				nonce: Buffer.alloc(0),
				keyID: 'devtools-placeholder',
			})

			const avatarReference = await database.insertMediaReference({
				mediaID: avatarObject.id,
				ownerType: 'user',
				ownerID: userId,
				intent: 'avatar',
			})

			try {
				const credentialArtifacts = await createCredentialArtifacts(password)

				const user = await database.insertUser({
					id: userId,
					username,
					displayName,
					email,
					recovery: false,
					mfaEnabled: false,
					defaultMFA: 'none',
					avatarReferenceId: avatarReference.id,
					primaryMFADeviceID: null,
					passkeyEncryptedKey: null,
					recoveryEncryptedKey: null,
					...credentialArtifacts,
				})

				return {
					user,
					avatarObject,
					avatarReference,
				}
			} catch (error) {
				await rollbackPlaceholderAvatar(dbClient, avatarReference.id, avatarObject.id)
				throw error
			}
		},
	}
}
