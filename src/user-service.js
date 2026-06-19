import { createHash, randomBytes } from 'node:crypto'
import { createRequire } from 'node:module'
import { loadEnvFiles, generateUUIDv7 } from '../../core-back/dist/index.js'
import { executeNexusDbOperation } from '../../core-back/dist/nexus/db.js'
import { createDatabase } from '../../auth-back/dist/infrastructure/database/index.js'
import {
	deriveKeyEncryptionKey,
	encryptGCM,
	pack,
} from '../../auth-back/dist/lib/encryption.js'

const authBackRequire = createRequire(new URL('../../auth-back/package.json', import.meta.url))
const { hash: hashPassword } = authBackRequire('bcrypt')

const BCRYPT_ROUNDS = 12
const PASSWORD_MIN_LENGTH = 8
const USER_KEY_BYTES = 32
const KEY_DERIVATION_SALT_BYTES = 16
const USER_LIST_FIELDS = ['id', 'username', 'displayName', 'email']
const USER_REF_FIELDS = ['id', 'email', 'createdAt']
const RESOURCE_REF_FIELDS = ['id', 'ownerId', 'mimeType', 'createdAt']
const PASSKEY_REQUIRED_FIELDS = [
	'id',
	'userId',
	'webauthnUserId',
	'credentialId',
	'publicKey',
	'counter',
	'deviceType',
	'backedUp',
	'aaguid',
]
const PASSKEY_OPTIONAL_FIELDS = [
	'transportsJson',
	'wrappedUserKey',
	'prfSalt',
	'prfEnabled',
	'name',
	'createdAt',
	'lastUsedAt',
]
const PASSKEY_OPTIONAL_FIELD_BY_DB_NAME = new Map([
	['transports_json', 'transportsJson'],
	['wrapped_user_key', 'wrappedUserKey'],
	['prf_salt', 'prfSalt'],
	['prf_enabled', 'prfEnabled'],
	['name', 'name'],
	['created_at', 'createdAt'],
	['last_used_at', 'lastUsedAt'],
])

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

async function listUsersPage(dbClient, page, pageSize) {
	const safePage = Number.isInteger(page) && page >= 0 ? page : 0
	const safePageSize = Number.isInteger(pageSize) && pageSize > 0 ? pageSize : 10
	const result = await dbClient.db({
		action: 'findMany',
		table: 'users',
		select: USER_LIST_FIELDS,
		orderBy: [
			{ field: 'username', direction: 'ascending' },
			{ field: 'id', direction: 'ascending' },
		],
		limit: safePageSize + 1,
		offset: safePage * safePageSize,
	})

	return {
		page: safePage,
		pageSize: safePageSize,
		hasNextPage: result.rows.length > safePageSize,
		users: result.rows.slice(0, safePageSize).map((row) => ({
			id: row.id,
			username: row.username,
			displayName: row.displayName,
			email: row.email,
		})),
	}
}

async function findSingleRow(dbClient, table, select, where) {
	const result = await dbClient.db({
		action: 'findFirst',
		table,
		select,
		where,
	})

	return result.rows[0] ?? null
}

async function findManyRows(dbClient, table, select, where) {
	const result = await dbClient.db({
		action: 'findMany',
		table,
		select,
		where,
		orderBy: [{ field: 'id', direction: 'ascending' }],
		limit: 500,
	})

	return result.rows
}

function normalizeCredentialRow(row) {
	return {
		id: row.id,
		userID: row.userId,
		webauthnUserID: row.webauthnUserId,
		credentialID: row.credentialId,
		publicKey: row.publicKey ?? null,
		counter: row.counter ?? null,
		deviceType: row.deviceType ?? null,
		backedUp: row.backedUp ?? null,
		transports: row.transportsJson ? JSON.parse(row.transportsJson) : [],
		aaguid: row.aaguid ?? null,
		wrappedUserKey: row.wrappedUserKey ?? null,
		prfSalt: row.prfSalt ?? null,
		prfEnabled: row.prfEnabled ?? null,
		name: row.name ?? null,
		createdAt: row.createdAt ?? null,
		lastUsedAt: row.lastUsedAt ?? null,
	}
}

async function listCredentialsSafe(dbClient, table, userId) {
	const omittedColumns = []
	const select = [...PASSKEY_REQUIRED_FIELDS, ...PASSKEY_OPTIONAL_FIELDS]

	while (true) {
		try {
			const result = await dbClient.db({
				action: 'findMany',
				table,
				select,
				where: [{ field: 'userId', operator: 'equals', value: userId }],
				orderBy: [{ field: 'id', direction: 'ascending' }],
				limit: 500,
			})

			return {
				rows: result.rows.map((row) => normalizeCredentialRow(row)),
				omittedColumns,
			}
		} catch (error) {
			const message = error instanceof Error ? error.message : String(error)
			const match = message.match(/column "([^"]+)" does not exist/i)
			const missingDbField = match?.[1]
			const missingField = missingDbField
				? PASSKEY_OPTIONAL_FIELD_BY_DB_NAME.get(missingDbField)
				: null

			if (!missingField) {
				throw error
			}

			const index = select.indexOf(missingField)
			if (index === -1) {
				throw error
			}

			select.splice(index, 1)
			omittedColumns.push(missingField)
		}
	}
}

async function getUserDetails(database, dbClient, userId) {
	const user = await database.getUserByID(userId)
	const [
		userRef,
		resourceRefs,
		mediaReferences,
		passkeyCredentials,
		mfaPasskeyCredentials,
		userMfaFactors,
	] =
		await Promise.all([
			findSingleRow(dbClient, 'user_refs', USER_REF_FIELDS, [
				{ field: 'id', operator: 'equals', value: user.id },
			]),
			findManyRows(dbClient, 'resource_refs', RESOURCE_REF_FIELDS, [
				{ field: 'ownerId', operator: 'equals', value: user.id },
			]),
			database.getMediaReferencesByOwner('user', user.id),
			listCredentialsSafe(dbClient, 'webauthn_credentials', user.id),
			listCredentialsSafe(dbClient, 'webauthn_mfa_credentials', user.id),
			database.listUserMfaFactorsByUserID(user.id),
		])

	const avatarReference = user.avatar?.id
		? await database.getMediaReferenceByID(user.avatar.id).catch(() => null)
		: null
	const avatarObject = avatarReference
		? await database.getMediaObjectByID(avatarReference.mediaID).catch(() => null)
		: null
	const mediaObjectIds = Array.from(
		new Set(
			mediaReferences
				.map((reference) => reference.mediaID)
				.filter((mediaId) => typeof mediaId === 'string' && mediaId.length > 0)
		)
	)
	const mediaObjects = (
		await Promise.all(
			mediaObjectIds.map((mediaId) =>
				database
					.getMediaObjectByID(mediaId)
					.then((mediaObject) => ({ mediaId, mediaObject }))
					.catch(() => null)
			)
		)
	).filter(Boolean)

	return {
		user,
		userRef,
		avatarReference,
		avatarObject,
		mediaReferences,
		mediaObjects,
		resourceRefs,
		passkeyCredentials: passkeyCredentials.rows,
		mfaPasskeyCredentials: mfaPasskeyCredentials.rows,
		userMfaFactors,
		credentialSchemaWarnings: {
			passkeyCredentials: passkeyCredentials.omittedColumns,
			mfaPasskeyCredentials: mfaPasskeyCredentials.omittedColumns,
		},
	}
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
		listUsersPage(page, pageSize) {
			return listUsersPage(dbClient, page, pageSize)
		},
		getUserDetails(userId) {
			return getUserDetails(database, dbClient, userId)
		},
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
