import { Writable } from 'node:stream'
import { createInterface } from 'node:readline/promises'
import { emitKeypressEvents } from 'node:readline'

class MutedOutput extends Writable {
	constructor(target) {
		super()
		this.target = target
		this.muted = false
	}

	_write(chunk, encoding, callback) {
		if (this.muted) {
			callback()
			return
		}

		this.target.write(chunk, encoding, callback)
	}
}

export class DevtoolsTui {
	constructor(props) {
		this.connection = props.connection
		this.userService = props.userService
		this.redisService = props.redisService
		this.databaseService = props.databaseService
		this.serviceUnenrollService = props.serviceUnenrollService
		this.defaultAvatarService = props.defaultAvatarService

		this.output = new MutedOutput(process.stdout)
		this.readline = createInterface({
			input: process.stdin,
			output: this.output,
			terminal: true,
		})
	}

	close() {
		this.readline.close()
	}

	printHeader() {
		console.log('')
		console.log('lumiCloud Devtools')
		console.log(`Connected to Nexus at ${this.connection.hostname}:${this.connection.port}`)
		console.log(`Registered as ${this.connection.appID}`)
		console.log('')
	}

	clearScreen() {
		if (!process.stdout.isTTY) return
		process.stdout.write('\x1b[2J\x1b[H')
	}

	getTerminalRows() {
		return Number.isInteger(process.stdout.rows) ? process.stdout.rows : 24
	}

	getUserListPageSize() {
		return Math.max(5, Math.min(20, this.getTerminalRows() - 11))
	}

	getTextPageSize() {
		return Math.max(8, this.getTerminalRows() - 6)
	}

	normalizeForDisplay(value) {
		if (typeof value === 'bigint') {
			return value.toString()
		}

		if (value instanceof Date) {
			return value.toISOString()
		}

		if (Buffer.isBuffer(value) || value instanceof Uint8Array) {
			const buffer = Buffer.from(value)
			return {
				type: 'bytes',
				length: buffer.length,
				hexPreview: buffer.toString('hex').slice(0, 64),
			}
		}

		if (Array.isArray(value)) {
			return value.map((item) => this.normalizeForDisplay(item))
		}

		if (value && typeof value === 'object') {
			return Object.fromEntries(
				Object.entries(value).map(([key, item]) => [key, this.normalizeForDisplay(item)])
			)
		}

		return value
	}

	sectionToLines(title, value) {
		const lines = [`${title}:`]
		const normalized = this.normalizeForDisplay(value)
		const serialized = JSON.stringify(normalized, null, 2) ?? 'null'

		for (const line of serialized.split('\n')) {
			lines.push(line)
		}

		lines.push('')
		return lines
	}

	buildUserDetailsLines(details) {
		return [
			...this.sectionToLines('User', details.user),
			...this.sectionToLines('User Ref', details.userRef),
			...this.sectionToLines('Avatar Reference', details.avatarReference),
			...this.sectionToLines('Avatar Object', details.avatarObject),
			...this.sectionToLines('Media References', details.mediaReferences),
			...this.sectionToLines('Media Objects', details.mediaObjects),
			...this.sectionToLines('Resource References', details.resourceRefs),
			...this.sectionToLines('Passkey Credentials', details.passkeyCredentials),
			...this.sectionToLines('MFA WebAuthn Credentials', details.mfaPasskeyCredentials),
			...this.sectionToLines('User MFA Factors', details.userMfaFactors),
			...this.sectionToLines('Credential Schema Warnings', details.credentialSchemaWarnings),
		]
	}

	async runFullscreenView({ render, onKeypress }) {
		if (!process.stdin.isTTY) {
			throw new Error('Interactive paging requires a TTY.')
		}

		this.readline.pause()
		emitKeypressEvents(process.stdin)

		const wasRaw = process.stdin.isRaw === true
		process.stdin.setRawMode(true)
		process.stdin.resume()

		try {
			return await new Promise((resolve, reject) => {
				let settled = false
				let queue = Promise.resolve()

				const cleanup = () => {
					process.stdin.off('keypress', handleKeypress)
				}

				const finish = (value) => {
					if (settled) return
					settled = true
					cleanup()
					resolve(value)
				}

				const fail = (error) => {
					if (settled) return
					settled = true
					cleanup()
					reject(error)
				}

				const renderNow = async () => {
					this.clearScreen()
					await render()
				}

				const handleKeypress = (input, key = {}) => {
					queue = queue
						.then(async () => {
							if (settled) return
							const shouldRender = await onKeypress(input, key, { finish, fail })
							if (!settled && shouldRender !== false) {
								await renderNow()
							}
						})
						.catch(fail)
				}

				process.stdin.on('keypress', handleKeypress)
				renderNow().catch(fail)
			})
		} finally {
			process.stdin.setRawMode(wasRaw)
			process.stdin.pause()
			this.readline.resume()
		}
	}

	async promptUserSelection(initialPage = 0) {
		const state = {
			page: initialPage,
			input: '',
			error: '',
			pageData: null,
		}

		return this.runFullscreenView({
			render: async () => {
				const pageData = await this.userService.listUsersPage(
					state.page,
					this.getUserListPageSize()
				)
				state.pageData = pageData

				console.log('View Users')
				console.log('')
				console.log(
					`Page ${state.page + 1}${pageData.hasNextPage ? '  (more pages available)' : ''}`
				)
				console.log('')

				if (pageData.users.length === 0) {
					console.log('No users found on this page.')
				} else {
					for (const [index, user] of pageData.users.entries()) {
						console.log(
							`${index + 1}. ${user.username} | ${user.displayName} | ${user.id}`
						)
					}
				}

				console.log('')
				console.log('Type a row number or one of the shown ids/usernames, then press Enter.')
				console.log('Use ←/↑ and →/↓ to switch pages. Press q to go back.')
				console.log('')
				console.log(`Selection: ${state.input || '(empty)'}`)

				if (state.error) {
					console.log('')
					console.log(state.error)
				}
			},
			onKeypress: async (input, key, controls) => {
				if (key.ctrl && key.name === 'c') {
					controls.fail(new Error('Interrupted'))
					return false
				}

				if (key.name === 'escape' || input?.toLowerCase() === 'q') {
					controls.finish(null)
					return false
				}

				if (key.name === 'left' || key.name === 'up') {
					state.page = Math.max(0, state.page - 1)
					state.input = ''
					state.error = ''
					return true
				}

				if (key.name === 'right' || key.name === 'down') {
					if (state.pageData?.hasNextPage) {
						state.page += 1
					}
					state.input = ''
					state.error = ''
					return true
				}

				if (key.name === 'backspace') {
					state.input = state.input.slice(0, -1)
					state.error = ''
					return true
				}

				if (key.name === 'return' || key.name === 'enter') {
					const typed = state.input.trim()

					if (!typed) {
						if (!state.pageData?.users.length) {
							controls.finish(null)
							return false
						}

						state.error = 'Enter a row number, user id, or username first.'
						return true
					}

					const rowNumber = Number.parseInt(typed, 10)
					if (
						Number.isInteger(rowNumber) &&
						rowNumber >= 1 &&
						rowNumber <= (state.pageData?.users.length ?? 0)
					) {
						controls.finish({
							page: state.page,
							user: state.pageData.users[rowNumber - 1],
						})
						return false
					}

					const matchingUser = state.pageData?.users.find(
						(user) => user.id === typed || user.username === typed
					)
					if (matchingUser) {
						controls.finish({
							page: state.page,
							user: matchingUser,
						})
						return false
					}

					state.error = 'Selection must match a row number, user id, or username on this page.'
					return true
				}

				if (input && !key.ctrl && !key.meta && input >= ' ' && input !== '\u007f') {
					state.input += input
					state.error = ''
				}

				return true
			},
		})
	}

	async viewPagedLines(title, lines) {
		const pageSize = this.getTextPageSize()
		const state = {
			page: 0,
			totalPages: Math.max(1, Math.ceil(Math.max(lines.length, 1) / pageSize)),
		}

		return this.runFullscreenView({
			render: async () => {
				const start = state.page * pageSize
				const pageLines = lines.slice(start, start + pageSize)

				console.log(title)
				console.log(`Page ${state.page + 1} of ${state.totalPages}`)
				console.log('')

				if (pageLines.length === 0) {
					console.log('(no data)')
				} else {
					for (const line of pageLines) {
						console.log(line)
					}
				}

				console.log('')
				console.log('Use ←/↑ and →/↓ to switch pages. Press Enter, Esc, or q to close.')
			},
			onKeypress: async (input, key, controls) => {
				if (key.ctrl && key.name === 'c') {
					controls.fail(new Error('Interrupted'))
					return false
				}

				if (
					key.name === 'return' ||
					key.name === 'enter' ||
					key.name === 'escape' ||
					input?.toLowerCase() === 'q'
				) {
					controls.finish(null)
					return false
				}

				if (key.name === 'left' || key.name === 'up') {
					state.page = Math.max(0, state.page - 1)
					return true
				}

				if (key.name === 'right' || key.name === 'down') {
					state.page = Math.min(state.totalPages - 1, state.page + 1)
					return true
				}

				if (key.name === 'home') {
					state.page = 0
					return true
				}

				if (key.name === 'end') {
					state.page = state.totalPages - 1
					return true
				}

				return false
			},
		})
	}

	async promptText(label, options = {}) {
		const suffix = options.defaultValue ? ` [${options.defaultValue}]` : ''

		while (true) {
			const answer = await this.readline.question(`${label}${suffix}: `)
			const normalized = answer.trim()
			const value = normalized || options.defaultValue || ''

			if (!value && !options.allowEmpty) {
				console.log('Value is required.')
				continue
			}

			if (options.validate) {
				const error = options.validate(value)
				if (error) {
					console.log(error)
					continue
				}
			}

			return value
		}
	}

	async promptSecret(label, options = {}) {
		while (true) {
			this.output.target.write(`${label}: `)
			this.output.muted = true
			const answer = await this.readline.question('')
			this.output.muted = false
			console.log('')

			if (!answer && !options.allowEmpty) {
				console.log('Value is required.')
				continue
			}

			if (options.validate) {
				const error = options.validate(answer)
				if (error) {
					console.log(error)
					continue
				}
			}

			return answer
		}
	}

	async promptChoice() {
		console.log('1. Create User')
		console.log('2. View Users')
		console.log('3. Set Auth Default Avatar')
		console.log('4. Clear Create Sessions')
		console.log('5. Clear Current Database')
		console.log('6. Unenroll Service From Nexus')
		console.log('7. Exit')
		console.log('')

		return this.promptText('Select an option', {
			validate: (value) =>
				value === '1' ||
				value === '2' ||
				value === '3' ||
				value === '4' ||
				value === '5' ||
				value === '6' ||
				value === '7'
					? null
					: 'Choose 1, 2, 3, 4, 5, 6, or 7.',
		})
	}

	async createUserFlow() {
		console.log('')
		console.log('Create User')
		console.log('')

		const username = await this.promptText('Username', {
			validate: this.userService.validateUsername,
		})
		const displayName = await this.promptText('Display name', {
			defaultValue: username,
		})
		const email = await this.promptText('Email', {
			validate: this.userService.validateEmail,
		})
		const password = await this.promptSecret('Password', {
			validate: this.userService.validatePassword,
		})
		const passwordConfirm = await this.promptSecret('Confirm password')

		if (password !== passwordConfirm) {
			console.log('Passwords do not match.')
			return
		}

		const result = await this.userService.createUser({
			username,
			displayName,
			email,
			password,
		})

		console.log('')
		console.log('User created.')
		console.log(`ID: ${result.user.id}`)
		console.log(`Username: ${result.user.username}`)
		console.log(`Email: ${result.user.email}`)
		console.log(`Avatar reference: ${result.avatarReference.id}`)
		console.log(`Avatar object: ${result.avatarObject.id}`)
		console.log('')
	}

	async clearCreateSessionsFlow() {
		console.log('')
		console.log('Clear Create Sessions')
		console.log('')

		const beforeCount = await this.redisService.countCreateSessions()
		console.log(`Found ${beforeCount} create session key${beforeCount === 1 ? '' : 's'}.`)

		if (beforeCount === 0) {
			console.log('')
			return
		}

		const confirm = await this.promptText('Delete them? [y/N]', {
			allowEmpty: true,
			validate: (value) => {
				const normalized = value.trim().toLowerCase()
				return normalized === '' || normalized === 'y' || normalized === 'n'
					? null
					: 'Enter y or n.'
			},
		})

		if (confirm.trim().toLowerCase() !== 'y') {
			console.log('Cancelled.')
			console.log('')
			return
		}

		const result = await this.redisService.clearCreateSessions()
		console.log(`Deleted ${result.deleted} create session key${result.deleted === 1 ? '' : 's'}.`)
		console.log('')
	}

	async viewUsersFlow() {
		let page = 0

		try {
			while (true) {
				const selection = await this.promptUserSelection(page)

				if (!selection) {
					return
				}

				page = selection.page
				const details = await this.userService.getUserDetails(selection.user.id)
				const lines = this.buildUserDetailsLines(details)

				await this.viewPagedLines(
					`User ${selection.user.username} (${selection.user.id})`,
					lines
				)
			}
		} finally {
			this.clearScreen()
			this.printHeader()
		}
	}

	async setAuthDefaultAvatarFlow() {
		console.log('')
		console.log('Set Auth Default Avatar')
		console.log('')

		const current = await this.defaultAvatarService.inspect()
		console.log(`Auth env file: ${current.authEnvPath}`)
		console.log(
			`Current default avatar reference: ${current.defaultAvatarReferenceID || '(not set)'}`
		)
		console.log('')
		console.log('Provide a path to an image file. It will be resized to a 512x512 PNG.')
		console.log('This only changes the default for future registrations.')
		console.log('Existing users keep their current avatar reference.')
		console.log('')

		const imagePath = await this.promptText('Image path')
		const result = await this.defaultAvatarService.setDefaultAvatar(imagePath)

		console.log('')
		console.log('Auth default avatar updated.')
		console.log(`Previous reference: ${result.previousDefaultAvatarReferenceID || '(not set)'}`)
		console.log(`New reference: ${result.avatarReference.id}`)
		console.log(`Media object: ${result.avatarObject.id}`)
		console.log(`Blob key: ${result.avatarObject.objectKey}`)
		console.log(`Auth env file: ${result.authEnvPath}`)
		console.log('')
		console.log('Restart auth-back so it reloads DEFAULT_AVATAR_REFERENCE_ID.')
		console.log('')
	}

	async clearCurrentDatabaseFlow() {
		console.log('')
		console.log('Clear Current Database')
		console.log('')

		const info = await this.databaseService.inspect()

		console.log(`Database: ${info.database.databaseName}`)
		console.log(`Host: ${info.database.host}:${info.database.port}`)
		console.log(`User: ${info.database.user || '(not shown)'}`)
		console.log(`Schemas found: ${info.schemas.length}`)
		console.log(`Tables found: ${info.tables.length}`)
		console.log('')

		if (info.schemas.length === 0 && info.tables.length === 0) {
			console.log('Nothing to clear.')
			console.log('')
			return
		}

		for (const schemaName of info.schemas) {
			const schemaTables = info.tables.filter((table) => table.schema === schemaName)
			console.log(`- ${schemaName}: ${schemaTables.length} table${schemaTables.length === 1 ? '' : 's'}`)
		}

		console.log('')
		console.log('This will DROP every non-system schema in the current database.')
		console.log('That means tables, views, sequences, functions, types, and data are gone.')
		console.log('You should restart Nexus after this so schema/migration caches do not lie to you.')
		console.log('')

		const typedConfirm = await this.promptText(
			`Type ${info.database.databaseName} to confirm`,
			{
				validate: (value) =>
					value === info.database.databaseName
						? null
						: `Confirmation must exactly match "${info.database.databaseName}".`,
			}
		)

		if (typedConfirm !== info.database.databaseName) {
			console.log('Cancelled.')
			console.log('')
			return
		}

		const result = await this.databaseService.clearEverything()

		console.log('')
		console.log('Database cleared.')
		console.log(`Dropped ${result.droppedSchemas.length} schema${result.droppedSchemas.length === 1 ? '' : 's'}.`)
		console.log(`Dropped ${result.droppedTables.length} table${result.droppedTables.length === 1 ? '' : 's'}.`)
		console.log('')
		console.log('Restart Nexus before using database-backed devtools again.')
		console.log('')
	}

	printServiceUnenrollSummary(services) {
		for (const [index, service] of services.entries()) {
			const targetCount = service.targets.length
			const certDirCount = service.certDirs.length
			const marker = targetCount > 0 ? '*' : ' '

			console.log(
				`${index + 1}. ${marker} ${service.name} — ${targetCount} removable target${targetCount === 1 ? '' : 's'}, ${certDirCount} cert dir${certDirCount === 1 ? '' : 's'}`
			)
		}
	}

	printServiceTargets(service) {
		console.log('')
		console.log(service.name)
		console.log(service.path)

		if (service.targets.length === 0) {
			console.log('No cert targets found.')
			return
		}

		for (const target of service.targets) {
			console.log(`- ${target.type}: ${target.path}`)
		}
	}

	async unenrollServiceFlow() {
		console.log('')
		console.log('Unenroll Service From Nexus')
		console.log('')

		const services = await this.serviceUnenrollService.listServices()

		if (services.length === 0) {
			console.log('No service directories found.')
			console.log('')
			return
		}

		this.printServiceUnenrollSummary(services)
		console.log('')
		console.log('* = has removable cert targets')
		console.log('')

		const answer = await this.promptText('Select a service number, or "all"', {
			validate: (value) => {
				const normalized = value.trim().toLowerCase()

				if (normalized === 'all') return null

				const number = Number.parseInt(normalized, 10)
				if (!Number.isInteger(number) || number < 1 || number > services.length) {
					return `Choose 1-${services.length}, or all.`
				}

				return null
			},
		})

		const normalized = answer.trim().toLowerCase()
		const selectedServices =
			normalized === 'all'
				? services.filter((service) => service.targets.length > 0)
				: [services[Number.parseInt(normalized, 10) - 1]]

		if (selectedServices.length === 0) {
			console.log('No services have cert targets to remove.')
			console.log('')
			return
		}

		console.log('')

		for (const service of selectedServices) {
			this.printServiceTargets(service)
		}

		console.log('')
		console.log('This removes local Nexus enrollment certs/keys.')
		console.log('Restart the service afterward so it re-enrolls cleanly.')
		console.log('')

		const confirmLabel =
			selectedServices.length === 1
				? `Type ${selectedServices[0].name} to confirm`
				: 'Type UNENROLL ALL to confirm'

		const expectedConfirm =
			selectedServices.length === 1
				? selectedServices[0].name
				: 'UNENROLL ALL'

		const confirm = await this.promptText(confirmLabel, {
			validate: (value) =>
				value === expectedConfirm
					? null
					: `Confirmation must exactly match "${expectedConfirm}".`,
		})

		if (confirm !== expectedConfirm) {
			console.log('Cancelled.')
			console.log('')
			return
		}

		const results = await this.serviceUnenrollService.unenrollMany(selectedServices)

		console.log('')

		for (const result of results) {
			console.log(`${result.service.name}:`)
			console.log(`  Removed: ${result.removed.length}`)
			console.log(`  Failed: ${result.failed.length}`)

			for (const removed of result.removed) {
				console.log(`  - removed ${removed.type}: ${removed.path}`)
			}

			for (const failed of result.failed) {
				console.log(`  - failed ${failed.type}: ${failed.path}`)
				console.log(`    ${failed.error}`)
			}
		}

		console.log('')
		console.log('Unenroll complete.')
		console.log('')
	}

	async run() {
		this.printHeader()

		while (true) {
			const choice = await this.promptChoice()

			if (choice === '7') {
				console.log('')
				console.log('Exiting.')
				return
			}

			try {
				if (choice === '1') {
					await this.createUserFlow()
					continue
				}

				if (choice === '2') {
					await this.viewUsersFlow()
					continue
				}

				if (choice === '3') {
					await this.setAuthDefaultAvatarFlow()
					continue
				}

				if (choice === '4') {
					await this.clearCreateSessionsFlow()
					continue
				}

				if (choice === '5') {
					await this.clearCurrentDatabaseFlow()
					continue
				}

				await this.unenrollServiceFlow()
			} catch (error) {
				const message = error instanceof Error ? error.message : String(error)
				console.log('')
				console.log(`Error: ${message}`)
				console.log('')
			}
		}
	}
}
