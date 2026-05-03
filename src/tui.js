import { Writable } from 'node:stream'
import { createInterface } from 'node:readline/promises'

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
		console.log('2. Clear Create Sessions')
		console.log('3. Exit')
		console.log('')

		return this.promptText('Select an option', {
			validate: (value) =>
				value === '1' || value === '2' || value === '3' ? null : 'Choose 1, 2, or 3.',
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

	async run() {
		this.printHeader()

		while (true) {
			const choice = await this.promptChoice()

			if (choice === '3') {
				console.log('')
				console.log('Exiting.')
				return
			}

			try {
				if (choice === '1') {
					await this.createUserFlow()
					continue
				}

				await this.clearCreateSessionsFlow()
			} catch (error) {
				const message = error instanceof Error ? error.message : String(error)
				console.log('')
				console.log(`Error: ${message}`)
				console.log('')
			}
		}
	}
}
