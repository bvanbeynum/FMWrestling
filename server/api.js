import client from "superagent";
import jwt from "jsonwebtoken";
import crypto from "crypto";
import config from "./config.js";
import { google } from "googleapis";
import fs, { stat } from "fs";
import path from "path";
import { getDualWrestlers, isGeminiQuotaError, isGeminiOverloadedError, extractOpponentTeam, extractEventDivision, extractEmailBody, extractEmailAttachments, getGoogleOAuthClient, calculatePercentile, buildHtmlTable, computeFortMillWeeklyHighlights } from "./middleware.js";
import { buildDivisionPrintDatasets, PRINT_DIVISION_GROUPS, isFortMillEvent } from "./leaderboardData.js";
import { generateLeaderboardPdfBuffer, buildLeaderboardEmailHtml } from "./leaderboardPdf.js";
import * as marked from './marked.cjs';
const markedParse = marked.marked;

const parseDivisionConfigs = (options = {}) => {
	if (options.includeAll) {
		return PRINT_DIVISION_GROUPS.map((group) => ({ key: group.key, includeTable: true }));
	}

	let selectedDivisionKeys;
	if (options.divisions !== undefined && options.divisions !== null) {
		const rawList = Array.isArray(options.divisions)
			? options.divisions
			: String(options.divisions).split(",");
		selectedDivisionKeys = rawList.map((item) => String(item).trim().toLowerCase()).filter(Boolean);
	} else {
		selectedDivisionKeys = PRINT_DIVISION_GROUPS.map((group) => group.key);
	}

	let tableKeySet = null;
	if (options.tables !== undefined && options.tables !== null) {
		if (options.tables === false || options.tables === "none" || options.tables === "") {
			tableKeySet = new Set();
		} else {
			const rawTables = Array.isArray(options.tables)
				? options.tables
				: String(options.tables).split(",");
			tableKeySet = new Set(rawTables.map((item) => String(item).trim().toLowerCase()).filter(Boolean));
		}
	}

	return PRINT_DIVISION_GROUPS
		.filter((group) => selectedDivisionKeys.includes(group.key))
		.map((group) => ({
			key: group.key,
			includeTable: tableKeySet === null
				? true
				: (tableKeySet.has("all") || tableKeySet.has(group.key))
		}));
};

const formatTodaySlashDate = (dateObject = new Date()) => {
	const monthText = String(dateObject.getMonth() + 1).padStart(2, "0");
	const dayText = String(dateObject.getDate()).padStart(2, "0");
	const yearText = String(dateObject.getFullYear());
	return `${monthText}/${dayText}/${yearText}`;
};

const formatStartTimeFromIso = (dateValue) => {
	if (!dateValue) return null;
	const isoString = dateValue instanceof Date ? dateValue.toISOString() : String(dateValue).trim();
	const timeMatch = isoString.match(/^\d{4}-\d{2}-\d{2}T(\d{2}):(\d{2})/);
	if (!timeMatch) return null;

	const hour24 = parseInt(timeMatch[1], 10);
	const minuteText = timeMatch[2];
	const period = hour24 >= 12 ? "PM" : "AM";
	const hour12 = hour24 % 12 === 0 ? 12 : hour24 % 12;
	return `${String(hour12).padStart(2, "0")}:${minuteText} ${period}`;
};

const normalizeDualWeightClass = (rawWeightClass) => {
	if (rawWeightClass === undefined || rawWeightClass === null) return rawWeightClass;
	const trimmed = String(rawWeightClass).trim();
	if (!trimmed) return trimmed;
	if (/^(?:hwt|hvwt|heavy\s*weight)\.?(?:\s*lbs?)?$/i.test(trimmed)) {
		return "285";
	}
	return trimmed.replace(/\s*lbs?\.?$/i, "").trim();
};

const parseWeightClass = (rawWeightClass) => {
	if (rawWeightClass === undefined || rawWeightClass === null) return null;
	const rawString = String(rawWeightClass).trim();
	if (!rawString) return null;
	if (/\b(?:hwt|hvwt|heavy\s*weight)\b/i.test(rawString)) return "285";
	const standardMatch = rawString.match(/(?:^|\D)(106|113|120|126|132|138|144|150|157|165|175|190|215|285)(?:\D|$)/);
	if (standardMatch) return standardMatch[1];
	const numericMatch = rawString.match(/\d{2,3}/);
	return numericMatch ? numericMatch[0] : null;
};

const api = {

	setRequestVars: (protocol, host) => {
		return {
			serverPath: config.apiUrl,
			logUrl: `${ protocol }://beynum.com/sys/api/addlog`
		};
	},

	authInternal: (forwardedIP) => {
		return !forwardedIP || /10\.(21|17)/g.test(forwardedIP) || /136\.57\.220\.105/g.test(forwardedIP); // Is the request being forwared through a proxy, or is the proxy IP internal
	},

	authAPI: async (serverPath, referer, cookie) => {
		const output = {};
		
		const pathRegex = new RegExp(serverPath.substring(serverPath.lastIndexOf("/") + 1)); // Build the regex based on the shorter path to the server
		output.isValid = pathRegex.test(referer); // The referer is the full URL, so it should include the server path
		
		if (output.isValid && cookie) {
			
			try {
				let tokenData = jwt.verify(cookie, config.jwt);
				let clientResponse = await client.get(`${ serverPath }/data/user?devicetoken=${ tokenData.token }`);
				const user = clientResponse.body.users[0];

				output.loggedInUser = {
					id: user.id,
					firstName: user.firstName,
					lastName: user.lastName,
					privileges: user.privileges,
					session: user.session,
					roles: user.roles
				};

				clientResponse = await client.get(`${ serverPath }/data/role`);

				// Add role privileges to any dev privileges added directly to the user
				output.loggedInUser.privileges = [...new Set(
						(output.loggedInUser.privileges || [])
							.map(privilege => privilege.token)
							.concat(clientResponse.body.roles
								.filter(role => output.loggedInUser.roles.some(userRole => userRole.id == role.id))
								.flatMap(role => role.privileges.map(privilege => privilege.token))
							)
					)];
			}
			catch { }

		}
		return output;
	},

	authPortal: async (cookie, urlPath, serverPath) => {
		const output = {};

		if (/^\/portal/.test(urlPath)) {
			if (!cookie) {
				output.status = 560;
				return output;
			}

			let tokenData;
			try {
				tokenData = jwt.verify(cookie, config.jwt);
			}
			catch (error) {
				output.status = 564;
				output.error = `Error decoding token: ${ cookie }`;
				return output;
			}

			if (!tokenData.token) {
				output.status = 561;
				output.error = "Invalid token";
				return output;
			}
			
			let clientResponse = null;
			try {
				clientResponse = await client.get(`${ serverPath }/data/user?devicetoken=${ tokenData.token }`);
			}
			catch (error) {
				output.status = 562;
				output.error = error.message;
				return output;
			}

			if (!clientResponse.body.users || clientResponse.body.users.length !== 1) {
				// Check if there is a pending deviceRequest token to accept
				try {
					const deviceRequestsResponse = await client.get(`${ serverPath }/data/devicerequest`);
					const deviceRequests = (deviceRequestsResponse.body && deviceRequestsResponse.body.deviceRequests) || [];
					const matchingDeviceRequest = deviceRequests.find(deviceRequest => deviceRequest.device && deviceRequest.device.token === tokenData.token);

					if (matchingDeviceRequest) {
						const userByEmailResponse = await client.get(`${ serverPath }/data/user?email=${ encodeURIComponent(matchingDeviceRequest.email) }`);
						const usersByEmail = (userByEmailResponse.body && userByEmailResponse.body.users) || [];

						if (usersByEmail.length > 0) {
							const targetUser = usersByEmail[0];
							const updatedDevices = (targetUser.devices || []).concat({
								...matchingDeviceRequest.device,
								created: matchingDeviceRequest.created || new Date(),
								lastAccess: new Date()
							});
							targetUser.devices = updatedDevices;

							await client.post(`${ serverPath }/data/user`).send({ user: targetUser });
							await client.delete(`${ serverPath }/data/devicerequest?id=${ matchingDeviceRequest.id }`);

							clientResponse = { body: { users: [targetUser] } };
						}
					}
				}
				catch (approvalError) {
					console.warn("Error approving device request token in authPortal:", approvalError.message);
				}
			}

			if (!clientResponse.body.users || clientResponse.body.users.length !== 1) {
				output.status = 563;
				output.error = `User not found with token ${ tokenData.token }`;
				return output;
			}

			output.user = {
				...clientResponse.body.users[0],
				devices: clientResponse.body.users[0].devices.map(device => ({
					...device,
					lastAccess: tokenData.token === device.token ? new Date() : device.lastAccess
				}))
			};

			try {
				await client.post(`${ serverPath }/data/user`).send({ user: output.user }).then();
			}
			catch (error) {
				output.status = 565;
				output.error = error.message;
				return output;
			}

			try {
				clientResponse = await client.get(`${ serverPath }/data/role`);
				const roles = clientResponse.body.roles;

				// Add role privileges to any dev privileges added directly to the user
				output.user.privileges = [...new Set(
					(output.user.privileges || [])
						.map(privilege => privilege.token)
						.concat(roles
							.filter(role => output.user.roles.some(userRole => userRole.id == role.id))
							.flatMap(role => role.privileges.map(privilege => privilege.token))
						)
				)];
				
			}
			catch (error) {
				output.status = 566;
				output.error = error.message;
				return output;
			}
		}
		
		output.status = 200;
		return output;
	},

	requestAccess: async (ipAddress, domainHost, userName, userEmail, userAgent, serverPath) => {
		const output = {},
			deviceToken = (Math.random() + 1).toString(36).substring(2,12),
			encryptedToken = jwt.sign({ token: deviceToken }, config.jwt),
			userRequest = {
				name: userName,
				email: userEmail,
				device: {
					token: deviceToken,
					ip: ipAddress,
					domain: domainHost,
					browser: userAgent
				}
			};
			
		try {
			await client.post(`${ serverPath }/data/devicerequest`).send({ devicerequest: userRequest }).then();
		}
		catch (error) {
			output.status = 560;
			output.error = error.message;
			return output;
		}

		let isEmailSent = false;
		try {
			const userLookupResponse = await client.get(`${ serverPath }/data/user?email=${ encodeURIComponent(userEmail) }`);
			const matchingUsers = (userLookupResponse.body && userLookupResponse.body.users) || [];

			if (matchingUsers.length > 0) {
				const approvalLinkUrl = `https://${ domainHost }/portal/index.html?token=${ encryptedToken }`;
				
				try {
					const configResponse = await client.get(`${ serverPath }/data/serverconfig?key=googleAuth`);
					const serverConfigs = configResponse.body && configResponse.body.serverConfigs;

					if (serverConfigs && serverConfigs.length > 0 && serverConfigs[0].value && serverConfigs[0].value.refreshToken) {
						const googleAuthVal = serverConfigs[0].value;
						const algorithm = 'aes-256-cbc';
						const keySecret = config.sessionSecret || config.jwt || "fortmill_wrestling_session_secret_key_123456789";
						const key = crypto.createHash('sha256').update(keySecret).digest();
						const refreshTokenParts = googleAuthVal.refreshToken.split(':');
						const iv = Buffer.from(refreshTokenParts.shift(), 'hex');
						const encryptedBuffer = Buffer.from(refreshTokenParts.join(':'), 'hex');
						const decipher = crypto.createDecipheriv(algorithm, key, iv);
						let decryptedBuffer = decipher.update(encryptedBuffer);
						decryptedBuffer = Buffer.concat([decryptedBuffer, decipher.final()]);
						const decryptedRefreshToken = decryptedBuffer.toString();

						const oAuth2Client = new google.auth.OAuth2(
							config.google.client_id,
							config.google.client_secret,
							config.google.redirect_uris[0]
						);
						oAuth2Client.setCredentials({ refresh_token: decryptedRefreshToken });

						const gmail = google.gmail({ version: 'v1', auth: oAuth2Client });

						const emailBodyHtml = `
							<div style="font-family: sans-serif; padding: 20px;">
								<h2>Access Approval Requested</h2>
								<p>A request to access <strong>The Wrestling Mill</strong> portal was made for <strong>${ userEmail }</strong> (${ userName }).</p>
								<p>If you requested this access, click the button below to approve and log in:</p>
								<p style="margin: 25px 0;">
									<a href="${ approvalLinkUrl }" style="background-color: #76b900; color: white; padding: 12px 24px; text-decoration: none; font-weight: bold; border-radius: 5px; display: inline-block;">Approve Access & Log In</a>
								</p>
								<p style="color: #666; font-size: 12px;">Or copy and paste this link into your browser: <br/><a href="${ approvalLinkUrl }">${ approvalLinkUrl }</a></p>
							</div>
						`;

						const boundary = `----=_Part_${ Math.random().toString().slice(2) }`;
						const emailLines = [
							`To: ${ userEmail }`,
							`Subject: Attempted Login - Access Approval Requested`,
							'MIME-Version: 1.0',
							`Content-Type: multipart/mixed; boundary="${ boundary }"`,
							'',
							`--${ boundary }`,
							'Content-Type: text/html; charset="UTF-8"',
							'Content-Transfer-Encoding: 7bit',
							'',
							emailBodyHtml,
							'',
							`--${ boundary }--`
						];

						const rawEmail = emailLines.join('\r\n');
						const base64EncodedEmail = Buffer.from(rawEmail).toString('base64url');

						await gmail.users.messages.send({
							userId: 'me',
							requestBody: {
								raw: base64EncodedEmail
							}
						});

						isEmailSent = true;
					}
				}
				catch (sendEmailError) {
					console.warn("Error sending approval email via googleapis in requestAccess:", sendEmailError.message);
				}
			}
		}
		catch (lookupError) {
			console.warn("Error looking up user by email in requestAccess:", lookupError.message);
		}

		output.status = 200;
		output.cookie = encryptedToken;
		output.data = { emailSent: isEmailSent };
		return output;
	},

	teamscheduleLoad: async (serverPath, startDate, endDate) => {
		const output = { data: {} };
		const teamEventUrl = `${ serverPath }/data/teamevent?${ startDate && endDate ? `startdate=${startDate}&enddate=${endDate}` : "" }`;
		const eventSelect = "sqlId,eventSystem,systemId,eventType,name,date,endDate,location,state,hasMatches";
		const eventUrl = `${ serverPath }/data/event?${ startDate && endDate ? `startdate=${startDate}&enddate=${endDate}&` : "" }select=${ eventSelect }`;

		try {
			const teamEventResponse = await client.get(teamEventUrl);
			output.data.teamEvents = teamEventResponse.body.teamEvents || [];

			try {
				const schoolResponse = await client.get(`${ serverPath }/data/school`);
				output.data.schools = (schoolResponse.body.schools || [])
					.map(schoolRecord => ({
						id: schoolRecord.id || schoolRecord._id,
						name: schoolRecord.name,
						classification: schoolRecord.classification,
						region: schoolRecord.region
					}));
			} catch (schoolError) {
				console.error("Error loading schools in teamscheduleLoad:", schoolError.message);
				output.data.schools = [];
			}

			try {
				const eventResponse = await client.get(eventUrl);
				output.data.events = eventResponse.body.events || [];
			} catch (eventError) {
				console.error("Error loading general events in teamscheduleLoad:", eventError.message);
				output.data.events = [];
			}

			const eventById = new Map();
			for (const eventRecord of output.data.events) {
				const eventIdStr = String(eventRecord.id || eventRecord._id || "");
				if (eventIdStr) {
					eventById.set(eventIdStr, eventRecord);
				}
			}

			output.data.teamEvents = output.data.teamEvents.map(teamEvent => {
				if (String(teamEvent.eventType || "").toLowerCase() === "dual" && teamEvent.eventId) {
					const linkedEvent = eventById.get(String(teamEvent.eventId));
					const firstMatchDivision = (linkedEvent && linkedEvent.matches && linkedEvent.matches[0] && (linkedEvent.matches[0].division || linkedEvent.matches[0].divisionConvert)) || null;
					if (firstMatchDivision) {
						return { ...teamEvent, division: firstMatchDivision };
					}
				}
				return teamEvent;
			});
		} catch (error) {
			output.status = 562;
			output.error = error.message;
			return output;
		}
		
		output.status = 200;		
		return output;
	},

	allscheduleLoad: async (serverPath, startDate, endDate, state) => {
		const output = { data: {} };
		let eventParameters = [];

		if (startDate && endDate) {
			eventParameters.push(`startdate=${ startDate }`);
			eventParameters.push(`enddate=${ endDate }`);
		}
		if (state) {
			eventParameters.push(`state=${ state }`);
		}

		const eventSelect = "sqlId,eventSystem,systemId,eventType,name,date,endDate,location,state,hasMatches";
		eventParameters.push(`select=${ eventSelect }`);

		const eventUrl = `${ serverPath }/data/event?${ eventParameters.join("&") }`;

		try {
			const eventResponse = await client.get(eventUrl);
			output.data.events = eventResponse.body.events || [];
		} catch (error) {
			output.status = 562;
			output.error = error.message;
			return output;
		}
		
		output.status = 200;		
		return output;
	},

	requestsLoad: async (serverPath) => {
		const output = {
			data: {}
		};

		try {
			const clientResponse = await client.get(`${ serverPath }/data/devicerequest`);
			output.data.deviceRequests = clientResponse.body.deviceRequests;
		}
		catch (error) {
			output.status = 561;
			output.error = error.message;
			return output;
		}

		try {
			const clientResponse = await client.get(`${ serverPath }/data/user`);
			output.data.users = clientResponse.body.users;
		}
		catch (error) {
			output.status = 562;
			output.error = error.message;
		}
		
		output.status = 200;
		return output;
	},

	requestsSave: async (body, serverPath) => {
		const output = {};

		if (!body) {
			output.status = 561;
			output.error = "Missing action";
			return output;
		}
		else if (body.save) {
			if (!body.save.request || !body.save.request.created || !body.save.request.device || !body.save.request.device.ip || !body.save.request.device.token) { 
				output.status = 562;
				output.error = "Invalid save request";
				return output;
			}
			if (!body.save.userId && !body.save.user) {
				output.status = 562;
				output.error = "Invalid user to save";
				return output;
			}
			if (body.save.user && (!body.save.user.firstName || !body.save.user.lastName || !body.save.user.email)) {
				output.status = 562;
				output.error = "Invalid user information for new user";
				return output;
			}

			let user;

			if (body.save.userId) {
				// Get user from DB
				try {
					const clientResponse = await client.get(`${ serverPath }/data/user?id=${ body.save.userId }`).then();
					
					if (!clientResponse.body.users.length === 1) {
						output.status = 563;
						output.error = "Invalid user ID";
						return output;
					}

					user = clientResponse.body.users[0];
				}
				catch (error) {
					output.status = 564;
					output.error = error.message;
					return output;
				}
			}
			else {
				// Build new user
				user = {
					firstName: body.save.user.firstName,
					lastName: body.save.user.lastName,
					email: body.save.user.email,
					devices: [],
					roles: []
				}
			}

			// Add the request to the devices
			user.devices.push({
				...body.save.request.device,
				created: body.save.request.created,
				lastAccess: null
			});

			let userId;
			try {
				const clientResponse = await client.post(`${ serverPath }/data/user`).send({ user: user }).then();
				userId = clientResponse.body.id;
			}
			catch (error) {
				output.status = 565;
				output.error = error.message;
				return output;
			}

			try {
				await client.delete(`${ serverPath }/data/devicerequest?id=${ body.save.request.id }`);
			}
			catch (error) {
				output.status = 566;
				output.error = error.message;
				return output;
			}

			output.status = 200;
			output.data = { userId: userId };
			return output;
		}
		else if (body.delete) {
			try {
				await client.delete(`${ serverPath }/data/devicerequest?id=${ body.delete }`);

				output.status = 200;
				output.data = { status: "ok" };
				return output;
			}
			catch (error) {
				output.status = 567;
				output.error = error.message;
				return output;
			}
		}
	},

	roleLoad: async (serverPath) => {
		const output = {
			data: {}
		};

		let roles = null;
		try {
			const clientResponse = await client.get(`${ serverPath }/data/role`);
			roles = clientResponse.body.roles;
		}
		catch (error) {
			output.status = 561;
			output.error = error.message;
			return output;
		}

		try {
			const clientResponse = await client.get(`${ serverPath }/data/user`);
			output.data.users = clientResponse.body.users.map(user => ({
				id: user.id,
				firstName: user.firstName,
				lastName: user.lastName,
				roles: user.roles
			}));
		}
		catch (error) {
			output.status = 562;
			output.error = error.message;
			return output;
		}

		try {
			const clientResponse = await client.get(`${ serverPath }/data/privilege`);
			output.data.privileges = clientResponse.body.privileges;
		}
		catch (error) {
			output.status = 564;
			output.error = error.message;
			return output;
		}

		try {
			output.data.roles = roles.map(role => ({
				...role,
				users: output.data.users
					.filter(user => user.roles && user.roles.some(userRole => userRole.id === role.id))
					.map(user => ({
						id: user.id,
						firstName: user.firstName,
						lastName: user.lastName
					}))
			}));
		}
		catch (error) {
			output.status = 563;
			output.error = error.message;
			return output;
		}

		output.status = 200;
		return output;
	},

	roleSave: async (body, serverPath) => {
		const output = {};

		if (!body) {
			output.status = 562;
			output.error = "Missing action";
			return output;
		}
		else if (body.saveRole) {
			let saveId = null;

			try {
				const clientResponse = await client.post(`${ serverPath }/data/role`).send({ role: body.saveRole }).then();
				saveId = clientResponse.body.id;
			}
			catch (error) {
				output.status = 561;
				output.error = error.message;
				return output;
			}

			try {
				const clientResponse = await client.get(`${ serverPath }/data/role?id=${ saveId }`).then();
				
				output.status = 200;
				output.data = { role: {...clientResponse.body.roles[0], users: [] } };
				return output;
			}
			catch (error) {
				output.status = 563;
				output.error = error.message;
				return output;
			}
		}
		else if (body.delete) {
			// Delete role from existing users
			let users = null;
			try {
				const clientResponse = await client.get(`${ serverPath }/data/user?roleid=${ body.delete }`).then();
				users = clientResponse.body.users.map(user => ({
					...user,
					roles: user.roles.filter(role => role.id !== body.delete)
				}));
			}
			catch (error) {
				output.status = 584;
				output.error = error.message;
				return output;
			}

			try {
				users.forEach(async user => await client.post(`${ serverPath }/data/user`).send({ user: user }).then());
			}
			catch (error) {
				output.status = 585;
				output.error = error.message;
				return output;
			}

			try {
				await client.delete(`${ serverPath }/data/role?id=${ body.delete }`);

				output.status = 200;
				output.data = { status: "ok" };
				return output;
			}
			catch (error) {
				output.status = 564;
				output.error = error.message;
				return output;
			}
		}
		else if (body.saveMember) {
			if (!body.saveMember.roleId || !body.saveMember.memberId) {
				output.status = 565;
				output.error = "Missing required parameters to save";
				return output;
			}

			let role = null,
				user = null;

			try {
				const clientResponse = await client.get(`${ serverPath }/data/role?id=${ body.saveMember.roleId }`).then();
				role = clientResponse.body.roles[0];
			}
			catch (error) {
				output.status = 566;
				output.error = error.message;
				return output;
			}

			try {
				const clientResponse = await client.get(`${ serverPath }/data/user?id=${ body.saveMember.memberId }`).then();
				user = clientResponse.body.users[0];
			}
			catch (error) {
				output.status = 567;
				output.error = error.message;
				return output;
			}
			
			user.roles = user.roles && user.roles.some(userRole => userRole.id === role.id) ? user.roles
				: (user.roles || []).concat({ id: role.id, name: role.name })

			try {
				await client.post(`${ serverPath }/data/user`).send({ user: user }).then();
			}
			catch (error) {
				output.status = 568;
				output.error = error.message;
				return output;
			}

			try {
				const clientResponse = await client.get(`${ serverPath }/data/user?roleid=${ role.id }`).then();
				role.users = clientResponse.body.users.map(user => ({ id: user.id, firstName: user.firstName, lastName: user.lastName }));
			}
			catch (error) {
				output.status = 569;
				output.error = error.message;
				return output;
			}

			output.status = 200;
			output.data = { role: role };
			return output;
		}
		else if (body.deleteMember) {
			if (!body.deleteMember.roleId || !body.deleteMember.memberId) {
				output.status = 570;
				output.error = "Missing required parameters to save";
				return output;
			}

			let user = null,
				role = null;

			try {
				const clientResponse = await client.get(`${ serverPath }/data/user?id=${ body.deleteMember.memberId }`).then();
				user = clientResponse.body.users[0];
			}
			catch (error) {
				output.status = 571;
				output.error = error.message;
				return output;
			}

			user.roles = user.roles ? user.roles.filter(role => role.id !== body.deleteMember.roleId) : [];
			
			try {
				await client.post(`${ serverPath }/data/user`).send({ user: user }).then();
			}
			catch (error) {
				output.status = 572;
				output.error = error.message;
				return output;
			}

			try {
				const clientResponse = await client.get(`${ serverPath }/data/role?id=${ body.deleteMember.roleId }`).then();
				role = clientResponse.body.roles[0];
			}
			catch (error) {
				output.status = 573;
				output.error = error.message;
				return output;
			}

			try {
				const clientResponse = await client.get(`${ serverPath }/data/user?roleid=${ role.id }`).then();
				role.users = clientResponse.body.users.map(user => ({ id: user.id, firstName: user.firstName, lastName: user.lastName }));
			}
			catch (error) {
				output.status = 574;
				output.error = error.message;
				return output;
			}

			output.status = 200;
			output.data = { role: role };
			return output;
		}
		else if (body.savePrivilege) {
			if (!body.savePrivilege.roleId || !body.savePrivilege.privilegeId) {
				output.status = 575;
				output.error = "Missing required parameters to save";
				return output;
			}

			let role = null,
				privilege = null;

			try {
				const clientResponse = await client.get(`${ serverPath }/data/role?id=${ body.savePrivilege.roleId }`).then();
				role = clientResponse.body.roles[0];
			}
			catch (error) {
				output.status = 576;
				output.error = error.message;
				return output;
			}

			try {
				const clientResponse = await client.get(`${ serverPath }/data/privilege?id=${ body.savePrivilege.privilegeId }`).then();
				privilege = clientResponse.body.privileges[0];
			}
			catch (error) {
				output.status = 577;
				output.error = error.message;
				return output;
			}

			role.privileges = role.privileges && role.privileges.some(rolePrivilege => rolePrivilege.id === privilege.id) ? role.privileges
				: (role.privileges || []).concat(privilege);
			
			try {
				await client.post(`${ serverPath }/data/role`).send({ role: role }).then();
			}
			catch (error) {
				output.status = 578;
				output.error = error.message;
				return output;
			}
	
			try {
				const clientResponse = await client.get(`${ serverPath }/data/user?roleid=${ role.id }`).then();
				role.users = clientResponse.body.users.map(user => ({ id: user.id, firstName: user.firstName, lastName: user.lastName }));
			}
			catch (error) {
				output.status = 579;
				output.error = error.message;
				return output;
			}

			output.status = 200;
			output.data = { role: role };
			return output;
		}
		else if (body.deletePrivilege) {
			if (!body.deletePrivilege.roleId || !body.deletePrivilege.privilegeId) {
				output.status = 580;
				output.error = "Missing required parameters to save";
				return output;
			}

			let role = null;

			try {
				const clientResponse = await client.get(`${ serverPath }/data/role?id=${ body.deletePrivilege.roleId }`).then();
				role = clientResponse.body.roles[0];
			}
			catch (error) {
				output.status = 581;
				output.error = error.message;
				return output;
			}

			role.privileges = role.privileges ? role.privileges.filter(privilege => privilege.id !== body.deletePrivilege.privilegeId) : [];
			
			try {
				await client.post(`${ serverPath }/data/role`).send({ role: role }).then();
			}
			catch (error) {
				output.status = 582;
				output.error = error.message;
				return output;
			}

			try {
				const clientResponse = await client.get(`${ serverPath }/data/user?roleid=${ role.id }`).then();
				role.users = clientResponse.body.users.map(user => ({ id: user.id, firstName: user.firstName, lastName: user.lastName }));
			}
			catch (error) {
				output.status = 583;
				output.error = error.message;
				return output;
			}

			output.status = 200;
			output.data = { role: role };
			return output;
		}
	},

	usersLoad: async (serverPath) => {
		const output = {
			data: {}
		};

		try {
			const clientResponse = await client.get(`${ serverPath }/data/user`);
			output.data.users = clientResponse.body.users;
		}
		catch (error) {
			output.status = 561;
			output.error = error.message;
			return output;
		}

		try {
			const clientResponse = await client.get(`${ serverPath }/data/role`);
			output.data.roles = clientResponse.body.roles.map(role => ({
				id: role.id,
				name: role.name
			}));
		}
		catch (error) {
			output.status = 562;
			output.error = error.message;
			return output;
		}

		output.status = 200;
		return output;
	},

	usersSave: async (body, serverPath) => {
		const output = {};

		if (!body) {
			output.status = 560;
			output.error = "Missing action";
			return output;
		}
		else if (body.saveUser) {
			let saveId = null;

			try {
				const clientResponse = await client.post(`${ serverPath }/data/user`).send({ user: body.saveUser }).then();
				saveId = clientResponse.body.id;
			}
			catch (error) {
				output.status = 561;
				output.error = error.message;
				return output;
			}

			try {
				const clientResponse = await client.get(`${ serverPath }/data/user?id=${ saveId }`).then();
				
				output.status = 200;
				output.data = { user: {...clientResponse.body.users[0] } };
				return output;
			}
			catch (error) {
				output.status = 563;
				output.error = error.message;
				return output;
			}
		}
		else if (body.deleteUser) {
			try {
				await client.delete(`${ serverPath }/data/user?id=${ body.deleteUser }`);

				output.status = 200;
				output.data = { status: "ok" };
				return output;
			}
			catch (error) {
				output.status = 564;
				output.error = error.message;
				return output;
			}
		}
		else if (body.deleteDevice) {
			if (!body.deleteDevice.userId || !body.deleteDevice.token) {
				output.status = 572;
				output.error = "Missing required parameters to save";
				return output;
			}

			let user = null;

			try {
				const clientResponse = await client.get(`${ serverPath }/data/user?id=${ body.deleteDevice.userId }`).then();
				user = clientResponse.body.users[0];
			}
			catch (error) {
				output.status = 573;
				output.error = error.message;
				return output;
			}

			user.devices = user.devices ? user.devices.filter(userDevice => userDevice.token !== body.deleteDevice.token) : [];
			
			try {
				await client.post(`${ serverPath }/data/user`).send({ user: user }).then();
			}
			catch (error) {
				output.status = 574;
				output.error = error.message;
				return output;
			}

			output.status = 200;
			output.data = { user: user };
			return output;
		}
		else if (body.saveRole) {
			if (!body.saveRole.userId || !body.saveRole.roleId) {
				output.status = 565;
				output.error = "Missing required parameters to save";
				return output;
			}

			let user = null,
				role = null;

			try {
				const clientResponse = await client.get(`${ serverPath }/data/user?id=${ body.saveRole.userId }`).then();
				user = clientResponse.body.users[0];
			}
			catch (error) {
				output.status = 566;
				output.error = error.message;
				return output;
			}

			try {
				const clientResponse = await client.get(`${ serverPath }/data/role?id=${ body.saveRole.roleId }`).then();
				role = clientResponse.body.roles[0];
			}
			catch (error) {
				output.status = 567;
				output.error = error.message;
				return output;
			}

			user.roles = user.roles && user.roles.some(userRole => userRole.id === role.id) ? user.roles // If already exists
				: (user.roles || []).concat({ id: role.id, name: role.name });
			
			try {
				await client.post(`${ serverPath }/data/user`).send({ user: user }).then();
			}
			catch (error) {
				output.status = 568;
				output.error = error.message;
				return output;
			}
	
			output.status = 200;
			output.data = { user: user };
			return output;
		}
		else if (body.deleteRole) {
			if (!body.deleteRole.userId || !body.deleteRole.roleId) {
				output.status = 569;
				output.error = "Missing required parameters to save";
				return output;
			}

			let user = null;

			try {
				const clientResponse = await client.get(`${ serverPath }/data/user?id=${ body.deleteRole.userId }`).then();
				user = clientResponse.body.users[0];
			}
			catch (error) {
				output.status = 570;
				output.error = error.message;
				return output;
			}

			user.roles = user.roles ? user.roles.filter(userRole => userRole.id !== body.deleteRole.roleId) : [];
			
			try {
				await client.post(`${ serverPath }/data/user`).send({ user: user }).then();
			}
			catch (error) {
				output.status = 571;
				output.error = error.message;
				return output;
			}

			output.status = 200;
			output.data = { user: user };
			return output;
		}

	},



	scmatTeamBulkSave: async (teamsSave, serverPath) => {
		const output = { data: { teams: [] } };

		for (let teamIndex = 0; teamIndex < teamsSave.length; teamIndex++) {

			let team = null;
			try {
				const clientResponse = await client.get(`${ serverPath }/data/scmatteam?exactname=${ teamsSave[teamIndex].name }`)

				if (clientResponse.body.scmatTeams.length > 0) {
					team = {
						...teamsSave[teamIndex],
						id: clientResponse.body.scmatTeams[0].id
					};
				}
				else {
					team = teamsSave[teamIndex];
				}
			}
			catch (error) {
				output.status = 561;
				output.data.teams.push({ index: teamIndex, error: error.message });
				continue;
			}

			try {
				const clientResponse = await client.post(`${ serverPath }/data/scmatteam`).send({ scmatteam: team }).then();
				output.data.teams.push({ index: teamIndex, id: clientResponse.body.id });
			}
			catch (error) {
				output.status = 562
				output.data.teams.push({ index: teamIndex, error: error.message });
			}

		}

		output.status = output.status || 200;
		return output;
	},

	eventsBulkSave: async (events, serverPath) => {
		const output = {};

		try {
			const clientResponse = await client
				.post(`${ serverPath }/data/event/bulk`)
				.send({ events })
				.then();
			
			output.status = clientResponse.status;
			output.data = clientResponse.body;
		}
		catch (error) {
			output.status = error.status || 500;
			output.error = error.message;
		}

		return output;
	},

	scmatTeamSearch: async (name, serverPath) => {
		const output = { data: {} };

		try {
			const clientResponse = await client.get(`${ serverPath }/data/scmatteam?name=${ name }`);
			output.data.scmatTeams = clientResponse.body.scmatTeams;
		}
		catch (error) {
			output.status = 561;
			output.error = error.message;
			return output;
		}

		try {
			const clientResponse = await client.get(`${ serverPath }/data/team`);
			const linkedTeamIds = clientResponse.body.teams.flatMap(team => (team.scmatTeams || []).map(scmatTeam => scmatTeam.id));

			output.data.scmatTeams = output.data.scmatTeams
				.filter(scmatTeam => !linkedTeamIds.includes(scmatTeam.id))
				.map(scmatTeam => ({
					id: scmatTeam.id,
					name: scmatTeam.name,
					lastUpdate: (scmatTeam.rankings || [])
						.map(rank => new Date(rank.date))
						.sort((dateA, dateB) => +dateB - +dateA)
						.find(() => true),
					lastRanking: (scmatTeam.rankings || [])
						.sort((rankA, rankB) => +(new Date(rankB.date)) - +(new Date(rankA.date)))
						.map(rank => rank.ranking)
						.find(() => true),
					wrestlerCount: (scmatTeam.wrestlers || []).length
				}));
		}
		catch (error) {
			output.status = 562;
			output.error = error.message;
			return output;
		}

		output.status = 200;
		return output;
	},

	wrestlerSearchRanking: async (state, weightClass, serverPath) => {
		const output = { data: {} };

		try {
			const clientResponse = await client.get(`${ serverPath }/data/school`);
			output.data.schools = clientResponse.body.schools
				.map(school => ({
					id: school.id,
					name: school.name,
					classification: school.classification,
					region: school.region
				}));
		}
		catch (error) {
			output.status = 564;
			output.error = error.message;
			return output;
		}

		const seasonStart = new Date() > new Date(new Date().getFullYear(), 11, 1) ?
				new Date(new Date().getFullYear(), 8, 1)
				: new Date(new Date().getFullYear() - 1, 8, 1);

		try {
			const clientResponse = await client.get(`${ serverPath }/data/wrestler?ratingsort=true&wrestledsince=${ seasonStart.toLocaleDateString() }&${ state ? `state=${ state }&` : "" }${ weightClass ? `lastweightclass=${ encodeURIComponent(weightClass) }` : "" }`);
			output.data.wrestlerRankings = clientResponse.body.wrestlers.map(wrestler => ({
				id: wrestler.id,
				name: wrestler.name,
				rating: wrestler.rating,
				deviation: wrestler.deviation,
				team: wrestler.schoolName || wrestler.lastTeam,
				weightClass: wrestler.lastWeightClass
			}));
		}
		catch (error) {
			output.status = 561;
			output.error = error.message;
			return output;
		}

		output.status = 200;
		return output;
	},

	wrestlerSearch: async (search, searchType, serverPath) => {
		const output = { data: {} }

		let query = "";
		if (searchType == "wrestler") {
			query = `name=${ search }`;
		}
		else if (searchType == "team") {
			query = `teampartial=${ search }`;
		}
		else {
			output.status = 562;
			output.error = "Missing search type";
			return output;
		}

		let wrestlers = null;
		try {
			const clientResponse = await client.get(`${ serverPath }/data/wrestler?${ query }`);
			wrestlers = clientResponse.body.wrestlers;
		}
		catch (error) {
			output.status = 561;
			output.error = error.message;
			return output;
		}

		try {
			output.data.wrestlers = wrestlers.map(wrestler => ({
				id: wrestler.id,
				name: wrestler.name,
				grade: wrestler.grade,
				rating: wrestler.rating,
				deviation: wrestler.deviation,
				team: wrestler.lastTeam,
				division: wrestler.schoolDivision,
				weightClass: wrestler.lastWeightClass,
				lastEvent: wrestler.lastEvent,
				teams: Array.isArray(wrestler.searchTeams) ? wrestler.searchTeams : []
			}));
		}
		catch (error) {
			output.status = 562;
			output.error = error.message;
			return output;
		}

		output.status = 200;
		return output;
	},

	wrestlerDetails: async (wrestlerId, wrestlerSqlId, serverPath) => {
		const output = { data: {} };

		let wrestler = null;
		try {
			const hasValidId = wrestlerId && wrestlerId !== "undefined" && wrestlerId !== "null";
			const hasValidSqlId = wrestlerSqlId && wrestlerSqlId !== "undefined" && wrestlerSqlId !== "null";

			let parameters = "";
			if (hasValidId) {
				parameters = `id=${ wrestlerId }`;
			}
			else if (hasValidSqlId) {
				parameters = `sqlid=${ wrestlerSqlId }`;
			}
			else {
				output.status = 560;
				output.error = "Missing wrestler id or sqlid parameter";
				return output;
			}

			const clientResponse = await client.get(`${ serverPath }/data/wrestler?${ parameters }`);
			const wrestlers = clientResponse.body?.wrestlers || [];
			wrestler = wrestlers[0];

			if (!wrestler) {
				output.status = 561;
				output.error = "Wrestler record not found";
				return output;
			}
		}
		catch (error) {
			output.status = 561;
			output.error = error.message;
			return output;
		}

		let wrestlerEvents = null;
		try {
			const clientResponse = await client.get(`${ serverPath }/data/wrestlerevent?wrestlerid=${ wrestler.id }`);
			wrestlerEvents = clientResponse.body.wrestlerEvents;
		}
		catch (error) {
			output.status = 562;
			output.error = error.message;
			return output;
		}
		
		let wrestlerRatings = [];
		try {
			const ratingResponse = await client.get(`${ serverPath }/data/wrestlerrating?wrestlerid=${ wrestler.id }`);
			wrestlerRatings = ratingResponse.body.wrestlerRatings || [];
		}
		catch (error) {
			output.status = 563;
			output.error = error.message;
			return output;
		}

		try {
			
			wrestler = {
				...wrestler,
				isFortMill: /fort mill/i.test(wrestler.schoolName),
				division: wrestler.schoolDivision,
				rating: wrestler.rating,
				deviation: wrestler.deviation,
				events: wrestlerEvents.map(event => ({
					...event,
					division: event.divisionConvert || event.division,
					weightClass: event.matches[0]?.weightClass || "",
					matches: event.matches
				})),
				ratingHistory: wrestlerRatings
			};
		
			let winningPaths = [];
			let losingPaths = [];
			try {
				if (wrestler.sqlId) {
					const pathResponse = await client.get(`${ serverPath }/memgraph/wrestlerfortmillpaths?sqlid=${ wrestler.sqlId }`);
					if (pathResponse.body) {
						const candidateWinning = pathResponse.body.candidateWinningPaths || pathResponse.body.winningPaths || [];
						const candidateLosing = pathResponse.body.candidateLosingPaths || pathResponse.body.losingPaths || [];

						const filterStrictUniquePaths = (candidatePaths = []) => {
							const uniquePaths = [];
							const usedNodeIds = new Set();

							for (const path of candidatePaths) {
								const pathNodeIds = (path.wrestlers || []).slice(1).map(w => w.id);
								const isDuplicate = pathNodeIds.some(id => usedNodeIds.has(id));

								if (!isDuplicate) {
									pathNodeIds.forEach(id => usedNodeIds.add(id));
									uniquePaths.push(path);
									if (uniquePaths.length === 5) break;
								}
							}

							return uniquePaths;
						};

						winningPaths = filterStrictUniquePaths(candidateWinning);
						losingPaths = filterStrictUniquePaths(candidateLosing);
					}
				}
			}
			catch { }

			wrestler = {
				...wrestler,
				winningPaths,
				losingPaths
			};

			output.data.wrestler = wrestler;
			output.status = 200;
			return output;
		}
		catch (error) {
			output.status = 564;
			output.error = error.message;
			return output;
		}
	},

	wrestlerOpponentsGraph: async (wrestlerId, timeframeMonths, serverPath) => {
		const output = { data: {} };

		try {
			const clientResponse = await client.get(`${ serverPath }/memgraph/wrestlergraph?sqlid=${ wrestlerId }&months=${ timeframeMonths || "" }`);
			output.data = clientResponse.body;
			output.status = 200;
		}
		catch (error) {
			output.status = 500;
			output.error = error.message;
		}

		return output;
	},

	opponentLoad: async (serverPath) => {
		const output = {
			data: {}
		};

		try {
			const clientResponse = await client.get(`${ serverPath }/data/wrestler?teamname=fort mill`);
			
			output.data.team = clientResponse.body.wrestlers
				.map(wrestler => ({
					id: wrestler.id,
					name: wrestler.name,
					lastEvent: wrestler.lastEvent,
					division: /(hs|high school|hs girls)/i.test(wrestler.schoolDivision) ? "Varsity"
						: /(jv|junior varsity)/i.test(wrestler.schoolDivision) ? "JV"
						: /(ms|middle school)/i.test(wrestler.schoolDivision) ? "MS"
						: (wrestler.schoolDivision || "").trim(),
					weightClass: parseWeightClass(wrestler.schoolWeightClass) || parseWeightClass(wrestler.lastWeightClass) || "",
					rating: wrestler.rating,
					deviation: wrestler.deviation
				}))
				.filter(wrestler => wrestler.lastEvent && new Date(wrestler.lastEvent.date) >= new Date(new Date().getFullYear() - 1, 8, 1));
		}
		catch (error) {
			output.status = 563;
			output.error = error.message;
			return output;
		}

		try {
			const clientResponse = await client.get(`${ serverPath }/data/school`);
			output.data.schools = clientResponse.body.schools
				.filter(school => !/^fort mill$/gi.test(school.name))
				.map(school => ({
					id: school.id,
					name: school.name,
					classification: school.classification,
					region: school.region
				}));
		}
		catch (error) {
			output.status = 564;
			output.error = error.message;
			return output;
		}

		output.status = 200;
		return output;
	},

	opponentSelect: async (opponentId, serverPath) => {
		const output = { data: {} };

		let opponentName = "";
		try {
			const clientResponse = await client.get(`${ serverPath }/data/school?id=${ opponentId }`);
			const opponentSchool = clientResponse.body.schools[0];
			opponentName = opponentSchool.name;
		}
		catch (error) {
			output.status = 561;
			output.error = error.message;
			return output;
		}

		let wrestlers = [];
		try {
			const clientResponse = await client.get(`${ serverPath }/data/wrestler?teamname=${ opponentName }`);
			wrestlers = clientResponse.body.wrestlers;
		}
		catch (error) {
			output.status = 563;
			output.error = error.message;
			return output;
		}

		let wrestlerEvents = [];
		try {
			const clientResponse = await client.get(`${ serverPath }/data/wrestlerevent?team=${ encodeURIComponent(opponentName) }`);
			wrestlerEvents = clientResponse.body.wrestlerEvents || [];
		}
		catch (error) {
			output.status = 563;
			output.error = error.message;
			return output;
		}

		try {
			const seasonStart = new Date() > new Date(new Date().getFullYear(), 11, 1) ?
				new Date(new Date().getFullYear(), 8, 1)
				: new Date(new Date().getFullYear() - 1, 8, 1);
			
			const outputWrestlers = wrestlers
				.filter(wrestler => wrestlerEvents.some(event => (event.wrestlerId == wrestler.id || (wrestler.sqlId && event.wrestlerSqlId == wrestler.sqlId)) && /^sc$/gi.test(event.locationState))) // Wrestler has wrestled in SC
				.map(wrestler => ({
					id: wrestler.id,
					name: wrestler.name,
					lastEvent: wrestler.lastEvent,
					division: /(hs|high school|hs girls)/i.test(wrestler.schoolDivision) ? "Varsity"
						: /(jv|junior varsity)/i.test(wrestler.schoolDivision) ? "JV"
						: /(ms|middle school)/i.test(wrestler.schoolDivision) ? "MS"
						: (wrestler.schoolDivision || "").trim(),
					weightClass: parseWeightClass(wrestler.schoolWeightClass) || parseWeightClass(wrestler.lastWeightClass) || "",
					rating: wrestler.rating,
					deviation: wrestler.deviation
				}))
				.filter(wrestler => 
					wrestler.lastEvent // Has a last event
					&& new Date(wrestler.lastEvent.date) >= seasonStart // Last event within the last school year
				);
			
			const allEvents = wrestlerEvents
				.filter(event => 
					new Date(event.date) >= seasonStart // Event within the last school year
					&& event.matches && event.matches.some(match => Boolean(parseWeightClass(match.weightClass))) // Has a numeric weight class
					&& outputWrestlers.some(wrestler => wrestler.id == event.wrestlerId) // Has a wrestler from the filtered wrestlers
				)
				.map(event => ({
					lookupKey: `${ new Date(event.date).toLocaleDateString() }|${ event.name }`,
					name: event.name,
					date: new Date(event.date),
					wrestlerId: event.wrestlerId,
					wrestlerWeightClass: (event.matches || []).map(match => parseWeightClass(match.weightClass)).find(Boolean) || parseWeightClass(event.weightClass) || null
				})),
				teamEvents = [...new Set(allEvents.map(event => event.lookupKey))].map(eventKey => 
					allEvents.filter(event => event.lookupKey == eventKey)
						.map(event => ({
							key: eventKey,
							name: event.name,
							date: event.date,
							wrestlers: allEvents
								.filter(event => event.lookupKey == eventKey)
								.map(event => ({
									id: event.wrestlerId,
									weightClass: event.wrestlerWeightClass
								}))
						}))
						.find(() => true)
				)
				.sort((eventA, eventB) => +eventB.date - +eventA.date);
			
			output.data.wrestlers = outputWrestlers;
			output.data.events = teamEvents;
		}
		catch (error) {
			output.status = 564;
			output.error = error.message;
			return output;
		}

		output.status = 200;
		return output;		
	},

	opponentSaveLineup: async (user, saveId, saveName, opponentId, startingWeightClass, lineup, serverPath) => {
		const output = { data: {} };
		
		let saveUser = null;
		try {
			const clientResponse = await client.get(`${ serverPath }/data/user?id=${ user.id }`);
			saveUser = clientResponse.body.users[0];
		}
		catch (error) {
			output.status = 561;
			output.error = error.message;
			return output;
		}

		try {
			if (!saveUser.session) {
				saveUser.session = {}
			}
			if (!saveUser.session.matchSave) {
				saveUser.session.matchSave = [];
			}
			
			if (!lineup && saveUser.session.matchSave.some(match => match["_id"] == saveId)) {
				// Delete the match
				saveUser.session.matchSave = saveUser.session.matchSave.filter(match => match["_id"] != saveId);
			}
			else if (saveUser.session.matchSave.some(match => match["_id"] == saveId)) {
				// Opponent exists, replace it
				saveUser.session.matchSave = saveUser.session.matchSave.map(match => {
					if (match["_id"] == saveId) {
						return {
							_id: saveId,
							name: saveName,
							opponentId: opponentId,
							startingWeightClass: startingWeightClass,
							lineup: lineup.map(lineupMatch => ({
								weightClass: lineupMatch.weightClass,
								isStaticTeam: lineupMatch.isStaticTeam,
								teamWrestlerId: lineupMatch.teamWrestlerId,
								teamScore: lineupMatch.teamScore,
								isStaticOpponent: lineupMatch.isStaticOpponent,
								opponentWrestlerId: lineupMatch.opponentWrestlerId,
								opponentScore: lineupMatch.opponentScore
							}))
						};
					}

					return match;
				});
			}
			else {
				// Opponent doesn't exist, add it
				saveUser.session.matchSave.push({
					name: saveName,
					opponentId: opponentId,
					startingWeightClass: startingWeightClass,
					lineup: lineup.map(lineupMatch => ({
						weightClass: lineupMatch.weightClass,
						isStaticTeam: lineupMatch.isStaticTeam,
						teamWrestlerId: lineupMatch.teamWrestlerId,
						teamScore: lineupMatch.teamScore,
						isStaticOpponent: lineupMatch.isStaticOpponent,
						opponentWrestlerId: lineupMatch.opponentWrestlerId,
						opponentScore: lineupMatch.opponentScore
					}))
				});
			}
		}
		catch (error) {
			output.status = 562;
			output.error = error.message;
			return output;
		}

		try {
			await client.post(`${ serverPath }/data/user`).send({ user: saveUser }).then();
		}
		catch (error) {
			output.status = 563;
			output.error = error.message;
			return output;
		}
		
		try {
			const clientResponse = await client.get(`${ serverPath }/data/user?id=${ user.id }`);
			const returnUser = clientResponse.body.users[0];

			output.status = 200;
			output.data.savedMatches = returnUser.session.matchSave;
			return output;
		}
		catch (error) {
			output.status = 564;
			output.error = error.message;
			return output;
		}
		
	},

	opponentMatchLoad: async (serverPath) => {
		const output = { data: {} };

		const today = new Date();
		const currentCalendarYear = today.getFullYear();
		const seasonStartYear = today.getMonth() >= 8 ? currentCalendarYear : currentCalendarYear - 1;
		const seasonStartDate = `${seasonStartYear}-09-01`;
		const seasonEndDate = `${seasonStartYear + 1}-08-31`;

		let rawWrestlers = [];
		try {
			const wrestlerResponse = await client.get(`${ serverPath }/data/wrestler?teamname=Fort%20Mill&state=SC`);
			rawWrestlers = wrestlerResponse.body.wrestlers || [];
		}
		catch (error) {
			output.status = 563;
			output.error = error.message;
			return output;
		}

		const team = rawWrestlers.map(wrestler => ({
			id: wrestler.id,
			sqlId: wrestler.sqlId,
			name: wrestler.name,
			grade: /(redshirt|college)/i.test(wrestler.grade) ? "College"
				: /(7th|8th)/i.test(wrestler.grade) ? "Middle School"
				: wrestler.grade,
			rating: wrestler.rating,
			deviation: wrestler.deviation,
			schoolDivision: wrestler.schoolDivision,
			lastEvent: wrestler.lastEvent,
			lastWeightClass: wrestler.lastWeightClass
		}));

		let teamEvents = [];
		if (team.length > 0) {
			try {
				const teamWrestlerIds = team.map(wrestler => wrestler.id);
				const eventsResponse = await client.get(`${ serverPath }/data/wrestlerevent?startdate=${seasonStartDate}&enddate=${seasonEndDate}&wrestlerids=${ encodeURIComponent(JSON.stringify(teamWrestlerIds)) }`);
				const rawEvents = eventsResponse.body.wrestlerEvents || [];
				teamEvents = rawEvents.map(wrestlerEvent => ({
					id: wrestlerEvent.id || wrestlerEvent._id,
					wrestlerId: wrestlerEvent.wrestlerId,
					name: wrestlerEvent.name,
					date: wrestlerEvent.date,
					division: wrestlerEvent.division,
					divisionConvert: wrestlerEvent.divisionConvert,
					weightClass: wrestlerEvent.weightClass,
					matches: (wrestlerEvent.matches || []).map(matchRecord => ({
						division: matchRecord.division,
						divisionConvert: matchRecord.divisionConvert,
						weightClass: matchRecord.weightClass,
						isWinner: matchRecord.isWinner
					}))
				}));
			}
			catch (error) {
				output.status = 564;
				output.error = error.message;
				return output;
			}
		}

		let schools = [];
		try {
			const schoolResponse = await client.get(`${ serverPath }/data/school`);
			schools = (schoolResponse.body.schools || [])
				.filter(school => !/^fort mill$/gi.test(school.name))
				.map(school => ({
					id: school.id,
					name: school.name,
					classification: school.classification,
					region: school.region
				}));
		}
		catch (error) {
			output.status = 565;
			output.error = error.message;
			return output;
		}

		output.data.schools = schools;
		output.data.team = team;
		output.data.teamEvents = teamEvents;
		output.status = 200;
		return output;
	},

	opponentMatchSelect: async (opponentId, serverPath) => {
		const output = { data: {} };

		if (!opponentId) {
			output.status = 561;
			output.error = "Opponent ID is required";
			return output;
		}

		let opponentSchool = null;
		try {
			const schoolResponse = await client.get(`${ serverPath }/data/school?id=${ opponentId }`);
			opponentSchool = (schoolResponse.body.schools || [])[0];
			if (!opponentSchool) {
				output.status = 562;
				output.error = "School not found";
				return output;
			}
		}
		catch (error) {
			output.status = 563;
			output.error = error.message;
			return output;
		}

		let rawWrestlers = [];
		try {
			const wrestlerResponse = await client.get(`${ serverPath }/data/wrestler?teamname=${ encodeURIComponent(opponentSchool.name) }&state=SC`);
			rawWrestlers = wrestlerResponse.body.wrestlers || [];
		}
		catch (error) {
			output.status = 564;
			output.error = error.message;
			return output;
		}

		const wrestlers = rawWrestlers.map(wrestler => ({
			id: wrestler.id,
			sqlId: wrestler.sqlId,
			name: wrestler.name,
			grade: /(redshirt|college)/i.test(wrestler.grade) ? "College"
				: /(7th|8th)/i.test(wrestler.grade) ? "Middle School"
				: wrestler.grade,
			rating: wrestler.rating,
			deviation: wrestler.deviation,
			schoolDivision: wrestler.schoolDivision,
			lastEvent: wrestler.lastEvent,
			lastWeightClass: wrestler.lastWeightClass
		}));

		const today = new Date();
		const currentCalendarYear = today.getFullYear();
		const seasonStartYear = today.getMonth() >= 8 ? currentCalendarYear : currentCalendarYear - 1;
		const seasonStartDate = `${seasonStartYear}-09-01`;
		const seasonEndDate = `${seasonStartYear + 1}-08-31`;

		let wrestlerEvents = [];
		if (wrestlers.length > 0) {
			try {
				const opponentWrestlerIds = wrestlers.map(wrestler => wrestler.id);
				const eventsResponse = await client.get(`${ serverPath }/data/wrestlerevent?startdate=${seasonStartDate}&enddate=${seasonEndDate}&wrestlerids=${ encodeURIComponent(JSON.stringify(opponentWrestlerIds)) }`);
				const rawEvents = eventsResponse.body.wrestlerEvents || [];
				wrestlerEvents = rawEvents.map(wrestlerEvent => ({
					id: wrestlerEvent.id || wrestlerEvent._id,
					wrestlerId: wrestlerEvent.wrestlerId,
					name: wrestlerEvent.name,
					date: wrestlerEvent.date,
					division: wrestlerEvent.division,
					divisionConvert: wrestlerEvent.divisionConvert,
					weightClass: wrestlerEvent.weightClass,
					matches: (wrestlerEvent.matches || []).map(matchRecord => ({
						division: matchRecord.division,
						divisionConvert: matchRecord.divisionConvert,
						weightClass: matchRecord.weightClass,
						isWinner: matchRecord.isWinner
					}))
				}));
			}
			catch (error) {
				output.status = 565;
				output.error = error.message;
				return output;
			}
		}

		output.data.school = opponentSchool;
		output.data.wrestlers = wrestlers;
		output.data.wrestlerEvents = wrestlerEvents;
		output.status = 200;
		return output;
	},

	opponentMatchSaveLineup: async (user, saveId, saveName, opponentId, startingWeightClass, lineup, serverPath) => {
		const output = { data: {} };

		let saveUser = null;
		try {
			const userResponse = await client.get(`${ serverPath }/data/user?id=${ user.id }`);
			saveUser = userResponse.body.users[0];
		}
		catch (error) {
			output.status = 561;
			output.error = error.message;
			return output;
		}

		try {
			if (!saveUser.session) {
				saveUser.session = {};
			}
			if (!saveUser.session.matchSave) {
				saveUser.session.matchSave = [];
			}

			const formattedLineup = lineup
				? lineup.map(lineupMatch => ({
					weightClass: lineupMatch.weightClass,
					isStaticTeam: lineupMatch.isStaticTeam,
					teamWrestlerId: lineupMatch.teamWrestlerId,
					teamScore: lineupMatch.teamScore,
					isStaticOpponent: lineupMatch.isStaticOpponent,
					opponentWrestlerId: lineupMatch.opponentWrestlerId,
					opponentScore: lineupMatch.opponentScore
				}))
				: null;

			if (!formattedLineup && saveUser.session.matchSave.some(savedMatch => savedMatch["_id"] == saveId)) {
				saveUser.session.matchSave = saveUser.session.matchSave.filter(savedMatch => savedMatch["_id"] != saveId);
			}
			else if (saveUser.session.matchSave.some(savedMatch => savedMatch["_id"] == saveId)) {
				saveUser.session.matchSave = saveUser.session.matchSave.map(savedMatch => {
					if (savedMatch["_id"] == saveId) {
						return {
							_id: saveId,
							name: saveName,
							opponentId: opponentId,
							startingWeightClass: startingWeightClass,
							lineup: formattedLineup
						};
					}
					return savedMatch;
				});
			}
			else if (formattedLineup) {
				saveUser.session.matchSave.push({
					name: saveName,
					opponentId: opponentId,
					startingWeightClass: startingWeightClass,
					lineup: formattedLineup
				});
			}
		}
		catch (error) {
			output.status = 562;
			output.error = error.message;
			return output;
		}

		try {
			await client.post(`${ serverPath }/data/user`).send({ user: saveUser });
		}
		catch (error) {
			output.status = 563;
			output.error = error.message;
			return output;
		}

		try {
			const updatedResponse = await client.get(`${ serverPath }/data/user?id=${ user.id }`);
			const updatedUser = updatedResponse.body.users[0];

			output.status = 200;
			output.data.savedMatches = updatedUser.session.matchSave;
			return output;
		}
		catch (error) {
			output.status = 564;
			output.error = error.message;
			return output;
		}
	},

	opponentReportLoad: async (serverPath) => {
		const output = {
			data: {}
		};

		try {
			const clientResponse = await client.get(`${ serverPath }/data/school`);
			output.data.schools = (clientResponse.body.schools || [])
				.filter(school => !/^fort mill$/gi.test(school.name))
				.map(school => ({
					id: school.id,
					name: school.name,
					classification: school.classification,
					region: school.region
				}));
			output.status = 200;
		}
		catch (error) {
			output.status = 564;
			output.error = error.message;
		}

		return output;
	},

	opponentReportSelect: async (opponentId, season, serverPath) => {
		const output = { data: {} };

		if (!opponentId) {
			output.status = 561;
			output.error = "Opponent ID is required";
			return output;
		}

		let opponentName = "";
		let opponentSchool = null;
		try {
			const schoolResponse = await client.get(`${ serverPath }/data/school?id=${ opponentId }`);
			opponentSchool = (schoolResponse.body.schools || [])[0];
			if (!opponentSchool) {
				output.status = 562;
				output.error = "School not found";
				return output;
			}
			opponentName = opponentSchool.name;
		}
		catch (error) {
			output.status = 563;
			output.error = error.message;
			return output;
		}

		let wrestlers = [];
		try {
			const wrestlerResponse = await client.get(`${ serverPath }/data/wrestler?teamname=${ encodeURIComponent(opponentName) }&state=SC`);
			wrestlers = wrestlerResponse.body.wrestlers || [];
		}
		catch (error) {
			output.status = 563;
			output.error = error.message;
			return output;
		}
		
		let startYear;
		if (season && /^\d{2}-\d{2}$/.test(season)) {
			const startYearShort = parseInt(season.split("-")[0], 10);
			startYear = 2000 + startYearShort;
		} else {
			const todayDate = new Date();
			const currentCalendarYear = todayDate.getFullYear();
			startYear = todayDate.getMonth() >= 8 ? currentCalendarYear : currentCalendarYear - 1;
		}
		const endYear = startYear + 1;
		
		const startDate = `${startYear}-09-01`;
		const endDate = `${endYear}-08-31`;

		let wrestlerEvents = [];
		try {
			const wrestlerEventsResponse = await client.get(`${ serverPath }/data/wrestlerevent?startdate=${startDate}&enddate=${endDate}&wrestlerids=${ encodeURIComponent(JSON.stringify(wrestlers.map(wrestler => wrestler.id))) }`);
			wrestlerEvents = wrestlerEventsResponse.body.wrestlerEvents || [];
		}
		catch (error) {
			output.status = 564;
			output.error = error.message;
			return output;
		}

		let fortMillWrestlerEvents = [];
		try {
			const fortMillEventsResponse = await client.get(`${ serverPath }/data/wrestlerevent?startdate=${startDate}&enddate=${endDate}&team=fort%20mill`);
			fortMillWrestlerEvents = fortMillEventsResponse.body.wrestlerEvents || [];
		}
		catch (error) {
			fortMillWrestlerEvents = [];
		}

		const fortMillEventKeys = new Set(
			fortMillWrestlerEvents.map(event => `${ new Date(event.date).toISOString().slice(0, 10) }|${ (event.name || "").toLowerCase().trim() }`)
		);

		output.data.school = opponentSchool;
		output.data.wrestlers = wrestlers.map(wrestler => ({
			id: wrestler.id,
			sqlId: wrestler.sqlId,
			name: wrestler.name,
			grade: /(redshirt|college)/i.test(wrestler.grade) ? "College"
				: /(7th|8th)/i.test(wrestler.grade) ? "Middle School"
				: wrestler.grade,
			rating: wrestler.rating,
			deviation: wrestler.deviation,
			searchTeams: wrestler.searchTeams,
			states: wrestler.states,
			schoolDivision: wrestler.schoolDivision,
			lastEvent: wrestler.lastEvent,
			lastWeightClass: wrestler.lastWeightClass
		}));

		output.data.wrestlerEvents = wrestlerEvents.map(event => {
			const eventDateKey = `${ new Date(event.date).toISOString().slice(0, 10) }|${ (event.name || "").toLowerCase().trim() }`;
			const isFortMillPresent = fortMillEventKeys.has(eventDateKey) || (event.matches || []).some(match => match.vsTeam && /fort mill/i.test(match.vsTeam));

			return {
				id: event.id || event._id,
				wrestlerId: event.wrestlerId,
				sqlId: event.sqlId,
				eventSystem: event.eventSystem,
				systemId: event.systemId,
				name: event.name,
				date: event.date,
				division: event.division,
				divisionConvert: event.divisionConvert,
				weightClass: event.weightClass,
				isFortMillPresent: isFortMillPresent,
				matches: (event.matches || []).map(match => ({
					division: match.division,
					divisionConvert: match.divisionConvert,
					weightClass: match.weightClass,
					vs: match.vs,
					vsTeam: match.vsTeam,
					vsRating: match.vsRating,
					isWinner: match.isWinner,
					winType: match.winType,
					isVsFortMill: Boolean(match.vsTeam && /fort mill/i.test(match.vsTeam))
				}))
			};
		});

		output.status = 200;
		return output;
	},

	opponentPlanLoad: async (serverPath) => {
		const output = {
			data: {}
		};

		try {
			const schoolResponse = await client.get(`${ serverPath }/data/school`);
			output.data.schools = (schoolResponse.body.schools || [])
				.filter(school => !/^fort mill$/gi.test(school.name))
				.map(school => ({
					id: school.id,
					name: school.name,
					classification: school.classification,
					region: school.region
				}));
			output.status = 200;
		}
		catch (fetchError) {
			output.status = 564;
			output.error = fetchError.message;
		}

		return output;
	},

	opponentPlanSelect: async (schoolId, user, serverPath) => {
		const output = { data: {} };

		if (!schoolId) {
			output.status = 561;
			output.error = "Opponent ID is required";
			return output;
		}

		let opponentSchool = null;
		try {
			const schoolResponse = await client.get(`${ serverPath }/data/school?id=${ schoolId }`);
			opponentSchool = (schoolResponse.body.schools || [])[0];

			if (!opponentSchool) {
				output.status = 562;
				output.error = "School not found";
				return output;
			}
		}
		catch (fetchError) {
			output.status = 563;
			output.error = fetchError.message;
			return output;
		}

		let rawOpponentWrestlers = [];
		try {
			const wrestlerResponse = await client.get(`${ serverPath }/data/wrestler?teamname=${ encodeURIComponent(opponentSchool.name) }&state=SC`);
			rawOpponentWrestlers = wrestlerResponse.body.wrestlers || [];
		}
		catch (fetchError) {
			output.status = 564;
			output.error = fetchError.message;
			return output;
		}

		let rawHomeWrestlers = [];
		try {
			const wrestlerResponse = await client.get(`${ serverPath }/data/wrestler?teamname=Fort%20Mill&state=SC`);
			rawHomeWrestlers = wrestlerResponse.body.wrestlers || [];
		}
		catch (fetchError) {
			output.status = 565;
			output.error = fetchError.message;
			return output;
		}

		const activeOpponentWrestlers = rawOpponentWrestlers.filter(wrestler => !/(redshirt|college)/i.test(wrestler.grade || ""));
		const activeHomeWrestlers = rawHomeWrestlers.filter(wrestler => !/(redshirt|college)/i.test(wrestler.grade || ""));

		const todayDate = new Date();
		const currentCalendarYear = todayDate.getFullYear();
		const seasonStartYear = todayDate.getMonth() >= 8 ? currentCalendarYear : currentCalendarYear - 1;

		const previousSeasonStartDate = `${seasonStartYear - 1}-09-01`;
		const currentSeasonStartDate = `${seasonStartYear}-09-01`;
		const currentSeasonEndDate = `${seasonStartYear + 1}-08-31`;

		let rawOpponentEvents = [];
		if (activeOpponentWrestlers.length > 0) {
			try {
				const opponentWrestlerIds = activeOpponentWrestlers.map(wrestler => wrestler.id);
				const wrestlerEventsResponse = await client.get(`${ serverPath }/data/wrestlerevent?startdate=${previousSeasonStartDate}&enddate=${currentSeasonEndDate}&wrestlerids=${ encodeURIComponent(JSON.stringify(opponentWrestlerIds)) }`);
				rawOpponentEvents = wrestlerEventsResponse.body.wrestlerEvents || [];
			}
			catch (fetchError) {
				output.status = 566;
				output.error = fetchError.message;
				return output;
			}
		}

		let rawHomeEvents = [];
		if (activeHomeWrestlers.length > 0) {
			try {
				const homeWrestlerIds = activeHomeWrestlers.map(wrestler => wrestler.id);
				const wrestlerEventsResponse = await client.get(`${ serverPath }/data/wrestlerevent?startdate=${previousSeasonStartDate}&enddate=${currentSeasonEndDate}&wrestlerids=${ encodeURIComponent(JSON.stringify(homeWrestlerIds)) }`);
				rawHomeEvents = wrestlerEventsResponse.body.wrestlerEvents || [];
			}
			catch (fetchError) {
				output.status = 567;
				output.error = fetchError.message;
				return output;
			}
		}

		let savedLineups = [];
		if (user && user.id) {
			try {
				const userResponse = await client.get(`${ serverPath }/data/user?id=${ user.id }`);
				const currentUser = (userResponse.body.users || [])[0];
				if (currentUser && currentUser.session && currentUser.session.planSave) {
					savedLineups = currentUser.session.planSave
						.filter(savedPlan => String(savedPlan.opponentId) === String(schoolId))
						.map(savedPlan => ({
							id: savedPlan["_id"] || savedPlan.id,
							name: savedPlan.name,
							opponentId: savedPlan.opponentId,
							updatedAt: savedPlan.updatedAt,
							slots: savedPlan.slots || []
						}));
				}
			}
			catch (userError) {
				savedLineups = [];
			}
		}

		output.data.opponentSchool = {
			id: opponentSchool.id,
			name: opponentSchool.name,
			classification: opponentSchool.classification,
			region: opponentSchool.region
		};
		output.data.currentSeasonStartDate = `${currentSeasonStartDate}T00:00:00.000Z`;

		output.data.opponentWrestlers = activeOpponentWrestlers.map(wrestler => ({
			id: wrestler.id,
			sqlId: wrestler.sqlId,
			name: wrestler.name,
			grade: /(7th|8th)/i.test(wrestler.grade || "") ? "Middle School" : wrestler.grade,
			rating: wrestler.rating || 0,
			deviation: wrestler.deviation || 0,
			lastWeightClass: wrestler.lastWeightClass
		}));

		output.data.opponentEvents = rawOpponentEvents.map(eventRecord => ({
			id: eventRecord.id || eventRecord._id,
			wrestlerId: eventRecord.wrestlerId,
			name: eventRecord.name,
			date: eventRecord.date,
			division: eventRecord.division,
			divisionConvert: eventRecord.divisionConvert,
			weightClass: eventRecord.weightClass,
			matches: (eventRecord.matches || []).map(matchRecord => ({
				division: matchRecord.division,
				divisionConvert: matchRecord.divisionConvert,
				weightClass: matchRecord.weightClass,
				isWinner: matchRecord.isWinner
			}))
		}));

		output.data.homeWrestlers = activeHomeWrestlers.map(wrestler => ({
			id: wrestler.id,
			sqlId: wrestler.sqlId,
			name: wrestler.name,
			grade: /(7th|8th)/i.test(wrestler.grade || "") ? "Middle School" : wrestler.grade,
			rating: wrestler.rating || 0,
			deviation: wrestler.deviation || 0,
			lastWeightClass: wrestler.lastWeightClass
		}));

		output.data.homeEvents = rawHomeEvents.map(eventRecord => ({
			id: eventRecord.id || eventRecord._id,
			wrestlerId: eventRecord.wrestlerId,
			name: eventRecord.name,
			date: eventRecord.date,
			division: eventRecord.division,
			divisionConvert: eventRecord.divisionConvert,
			weightClass: eventRecord.weightClass,
			matches: (eventRecord.matches || []).map(matchRecord => ({
				division: matchRecord.division,
				divisionConvert: matchRecord.divisionConvert,
				weightClass: matchRecord.weightClass,
				isWinner: matchRecord.isWinner
			}))
		}));

		output.data.savedLineups = savedLineups;
		output.status = 200;
		return output;
	},

	opponentPlanOptimize: async (schoolId, mode, weightClasses, serverPath) => {
		const geminiApiKey = config.geminiAPIKey;
		if (!geminiApiKey) {
			return { error: "GEMINI_API_KEY not configured", status: 500 };
		}

		if (!weightClasses || weightClasses.length === 0) {
			return { error: "Missing weightClasses payload", status: 400 };
		}

		const geminiUrl = `https://generativelanguage.googleapis.com/v1beta/models/${ config.geminiModel }:generateContent?key=${geminiApiKey}`;

		const prompt = `
You are a High School Wrestling Dual Meet Lineup Optimization Engine. Given a 14-weight-class JSON array containing locked slots, \`homeCandidates\` (Fort Mill), and \`opponentCandidates\`, compute the optimal 14-weight-class lineup that maximizes Expected Team Point Differential (Home Points minus Opponent Points).

### 1. Mandatory Lock & Uniqueness Rules
- **Respect All Locked Slots:**
  - If \`isOpponentLocked\` is \`true\` for a weight class, you MUST set \`opponentWrestlerId\` to \`lockedOpponentWrestlerId\` (including \`null\` if locked as an open forfeit).
  - If \`isHomeLocked\` is \`true\` for a weight class, you MUST set \`homeWrestlerId\` to \`lockedHomeWrestlerId\` (including \`null\` if locked as an open forfeit).
- **Unique Assignment:** Each wrestler has a unique \`id\`. A wrestler CANNOT be assigned to more than one weight class across the entire 14-weight-class lineup (applies to both Home and Opponent). Any wrestler locked into a slot CANNOT be used in any other weight class.
- **Eligibility:** For unlocked slots, a wrestler may ONLY be assigned to a weight class if they appear in that weight class's \`homeCandidates\` or \`opponentCandidates\`, or \`null\` for an open forfeit.

### 2. Two-Stage Lineup Construction
1. **Opponent Lineup (for weight classes where \`isOpponentLocked === false\`):**
   - Predict the opponent's strongest starting lineup by prioritizing wrestlers at their \`baseWeightClass\` with the highest match volume (\`matchesAtWeight\` and \`totalSeasonMatches\`) and highest \`effectiveRating\`, while avoiding open forfeits when a bump-eligible wrestler can cover an empty weight class.
2. **Home Counter-Lineup (for weight classes where \`isHomeLocked === false\`):**
   - Globally assign available \`homeCandidates\` across all unlocked weight classes to maximize total team point differential (Home Points minus Opponent Points).
   - Each candidate's \`effectiveRating\` already incorporates the proportional weight-jump bump penalty when \`isBump\` is \`true\`.

### 3. Standard High School Dual Meet Scoring Rubric (3 / 4 / 5 / 6 Points)
Using \`effectiveRatingDiff = homeCandidate.effectiveRating - opponentCandidate.effectiveRating\`:
- Both \`homeWrestlerId\` and \`opponentWrestlerId\` are \`null\`: \`projectedPoints = 0\`, \`projectedOutcome = "OPEN 0"\`
- \`homeWrestlerId\` assigned and \`opponentWrestlerId\` is \`null\`: \`projectedPoints = 6\`, \`projectedOutcome = "FORFEIT +6"\`
- \`homeWrestlerId\` is \`null\` and \`opponentWrestlerId\` assigned: \`projectedPoints = -6\`, \`projectedOutcome = "FORFEIT -6"\`
- \`effectiveRatingDiff > 250\`: \`projectedPoints = 6\`, \`projectedOutcome = "PIN +6"\`
- \`175 < effectiveRatingDiff <= 250\`: \`projectedPoints = 5\`, \`projectedOutcome = "TF +5"\`
- \`100 < effectiveRatingDiff <= 175\`: \`projectedPoints = 4\`, \`projectedOutcome = "MAJ +4"\`
- \`0 <= effectiveRatingDiff <= 100\`: \`projectedPoints = 3\`, \`projectedOutcome = "DEC +3"\`
- \`-100 <= effectiveRatingDiff < 0\`: \`projectedPoints = -3\`, \`projectedOutcome = "DEC -3"\`
- \`-175 <= effectiveRatingDiff < -100\`: \`projectedPoints = -4\`, \`projectedOutcome = "MAJ -4"\`
- \`-250 <= effectiveRatingDiff < -175\`: \`projectedPoints = -5\`, \`projectedOutcome = "TF -5"\`
- \`effectiveRatingDiff < -250\`: \`projectedPoints = -6\`, \`projectedOutcome = "PIN -6"\`

### 4. Strict JSON Output Schema
Respond ONLY with raw, valid JSON (no markdown fences, no commentary) matching this exact schema:
{
  "summary": {
    "homeTotalPoints": number,
    "opponentTotalPoints": number
  },
  "lineup": [
    {
      "weightClass": string,
      "homeWrestlerId": string | null,
      "opponentWrestlerId": string | null,
      "isHomeBump": boolean,
      "isOpponentBump": boolean,
      "projectedPoints": number,
      "projectedOutcome": string,
      "coachingNote": string
    }
  ]
}

### Input Data
${ JSON.stringify({ mode: mode || "ai", weightClasses: weightClasses }) }
`;

		const requestBody = { contents: [{ parts: [{ text: prompt }] }] };

		let parsedOptimization = null;
		try {
			const geminiResponse = await client.post(geminiUrl).set("Content-Type", "application/json").send(requestBody);

			if (geminiResponse.status === 200 && geminiResponse.body.candidates && geminiResponse.body.candidates[0].content.parts[0].text) {
				let responseText = geminiResponse.body.candidates[0].content.parts[0].text;
				responseText = responseText.replace(/```json/gi, "").replace(/```/g, "").trim();
				parsedOptimization = JSON.parse(responseText);
			} else {
				return { error: `Gemini API returned status ${geminiResponse.status}`, status: 580 };
			}
		}
		catch (geminiError) {
			return { error: geminiError.message, status: 580 };
		}

		const assignedHomeIds = [];
		const assignedOpponentIds = [];

		weightClasses.forEach(weightClassInput => {
			if (weightClassInput.isHomeLocked && weightClassInput.lockedHomeWrestlerId) {
				assignedHomeIds.push(String(weightClassInput.lockedHomeWrestlerId));
			}
			if (weightClassInput.isOpponentLocked && weightClassInput.lockedOpponentWrestlerId) {
				assignedOpponentIds.push(String(weightClassInput.lockedOpponentWrestlerId));
			}
		});

		let homeTotalPoints = 0;
		let opponentTotalPoints = 0;

		const verifiedLineup = weightClasses.map(weightClassInput => {
			const rawLineupEntry = ((parsedOptimization && parsedOptimization.lineup) || []).find(
				lineupItem => String(lineupItem.weightClass) === String(weightClassInput.weightClass)
			) || {};

			let resolvedHomeId = null;
			if (weightClassInput.isHomeLocked) {
				resolvedHomeId = weightClassInput.lockedHomeWrestlerId || null;
			} else if (rawLineupEntry.homeWrestlerId) {
				const candidateHomeId = String(rawLineupEntry.homeWrestlerId);
				const isEligibleHome = (weightClassInput.homeCandidates || []).some(
					candidate => String(candidate.id) === candidateHomeId
				);
				if (isEligibleHome && !assignedHomeIds.includes(candidateHomeId)) {
					resolvedHomeId = rawLineupEntry.homeWrestlerId;
					assignedHomeIds.push(candidateHomeId);
				}
			}

			let resolvedOpponentId = null;
			if (weightClassInput.isOpponentLocked) {
				resolvedOpponentId = weightClassInput.lockedOpponentWrestlerId || null;
			} else if (rawLineupEntry.opponentWrestlerId) {
				const candidateOpponentId = String(rawLineupEntry.opponentWrestlerId);
				const isEligibleOpponent = (weightClassInput.opponentCandidates || []).some(
					candidate => String(candidate.id) === candidateOpponentId
				);
				if (isEligibleOpponent && !assignedOpponentIds.includes(candidateOpponentId)) {
					resolvedOpponentId = rawLineupEntry.opponentWrestlerId;
					assignedOpponentIds.push(candidateOpponentId);
				}
			}

			const homeCandidate = resolvedHomeId
				? (weightClassInput.homeCandidates || []).find(candidate => String(candidate.id) === String(resolvedHomeId)) || null
				: null;
			const opponentCandidate = resolvedOpponentId
				? (weightClassInput.opponentCandidates || []).find(candidate => String(candidate.id) === String(resolvedOpponentId)) || null
				: null;

			let projectedPoints = 0;
			let projectedOutcome = "OPEN 0";

			if (homeCandidate && !opponentCandidate) {
				projectedPoints = 6;
				projectedOutcome = "FORFEIT +6";
			} else if (!homeCandidate && opponentCandidate) {
				projectedPoints = -6;
				projectedOutcome = "FORFEIT -6";
			} else if (homeCandidate && opponentCandidate) {
				const effectiveHomeRating = homeCandidate.effectiveRating !== undefined ? homeCandidate.effectiveRating : homeCandidate.rating || 0;
				const effectiveOpponentRating = opponentCandidate.effectiveRating !== undefined ? opponentCandidate.effectiveRating : opponentCandidate.rating || 0;
				const effectiveRatingDiff = effectiveHomeRating - effectiveOpponentRating;

				if (effectiveRatingDiff > 250) {
					projectedPoints = 6;
					projectedOutcome = "PIN +6";
				} else if (effectiveRatingDiff > 175) {
					projectedPoints = 5;
					projectedOutcome = "TF +5";
				} else if (effectiveRatingDiff > 100) {
					projectedPoints = 4;
					projectedOutcome = "MAJ +4";
				} else if (effectiveRatingDiff >= 0) {
					projectedPoints = 3;
					projectedOutcome = "DEC +3";
				} else if (effectiveRatingDiff >= -100) {
					projectedPoints = -3;
					projectedOutcome = "DEC -3";
				} else if (effectiveRatingDiff >= -175) {
					projectedPoints = -4;
					projectedOutcome = "MAJ -4";
				} else if (effectiveRatingDiff >= -250) {
					projectedPoints = -5;
					projectedOutcome = "TF -5";
				} else {
					projectedPoints = -6;
					projectedOutcome = "PIN -6";
				}
			}

			if (projectedPoints > 0) {
				homeTotalPoints += projectedPoints;
			} else if (projectedPoints < 0) {
				opponentTotalPoints += Math.abs(projectedPoints);
			}

			return {
				weightClass: weightClassInput.weightClass,
				homeWrestlerId: homeCandidate ? homeCandidate.id : null,
				opponentWrestlerId: opponentCandidate ? opponentCandidate.id : null,
				isHomeBump: Boolean(homeCandidate && homeCandidate.isBump),
				isOpponentBump: Boolean(opponentCandidate && opponentCandidate.isBump),
				projectedPoints: projectedPoints,
				projectedOutcome: projectedOutcome,
				coachingNote: rawLineupEntry.coachingNote || ""
			};
		});

		return {
			optimization: {
				summary: {
					homeTotalPoints: homeTotalPoints,
					opponentTotalPoints: opponentTotalPoints
				},
				lineup: verifiedLineup
			}
		};
	},

	opponentPlanSave: async (user, schoolId, saveId, saveName, isDelete, slots, serverPath) => {
		const output = { data: {} };

		if (!user || !user.id) {
			output.status = 401;
			output.error = "Unauthorized";
			return output;
		}

		let saveUser = null;
		try {
			const userResponse = await client.get(`${ serverPath }/data/user?id=${ user.id }`);
			saveUser = (userResponse.body.users || [])[0];
		}
		catch (fetchError) {
			output.status = 561;
			output.error = fetchError.message;
			return output;
		}

		if (!saveUser) {
			output.status = 561;
			output.error = "User not found";
			return output;
		}

		try {
			if (!saveUser.session) {
				saveUser.session = {};
			}
			if (!saveUser.session.planSave) {
				saveUser.session.planSave = [];
			}

			const normalizedSlots = (slots || []).map(slotItem => ({
				weightClass: slotItem.weightClass,
				homeWrestlerId: slotItem.homeWrestlerId || null,
				isHomeLocked: Boolean(slotItem.isHomeLocked),
				homeScore: Number(slotItem.homeScore) || 0,
				opponentWrestlerId: slotItem.opponentWrestlerId || null,
				isOpponentLocked: Boolean(slotItem.isOpponentLocked),
				opponentScore: Number(slotItem.opponentScore) || 0,
				coachingNote: slotItem.coachingNote || ""
			}));

			if (isDelete && saveId && saveUser.session.planSave.some(savedPlan => String(savedPlan["_id"] || savedPlan.id) === String(saveId))) {
				saveUser.session.planSave = saveUser.session.planSave.filter(
					savedPlan => String(savedPlan["_id"] || savedPlan.id) !== String(saveId)
				);
			} else if (saveId && saveUser.session.planSave.some(savedPlan => String(savedPlan["_id"] || savedPlan.id) === String(saveId))) {
				saveUser.session.planSave = saveUser.session.planSave.map(savedPlan => {
					if (String(savedPlan["_id"] || savedPlan.id) === String(saveId)) {
						return {
							_id: saveId,
							name: saveName,
							opponentId: schoolId,
							updatedAt: new Date(),
							slots: normalizedSlots
						};
					}
					return savedPlan;
				});
			} else {
				saveUser.session.planSave.push({
					name: saveName,
					opponentId: schoolId,
					updatedAt: new Date(),
					slots: normalizedSlots
				});
			}
		}
		catch (updateError) {
			output.status = 562;
			output.error = updateError.message;
			return output;
		}

		try {
			await client.post(`${ serverPath }/data/user`).send({ user: saveUser });
		}
		catch (saveError) {
			output.status = 563;
			output.error = saveError.message;
			return output;
		}

		try {
			const verifyResponse = await client.get(`${ serverPath }/data/user?id=${ user.id }`);
			const returnUser = (verifyResponse.body.users || [])[0];
			const allSavedPlans = (returnUser && returnUser.session && returnUser.session.planSave) || [];

			output.status = 200;
			output.data.savedLineups = allSavedPlans
				.filter(savedPlan => String(savedPlan.opponentId) === String(schoolId))
				.map(savedPlan => ({
					id: savedPlan["_id"] || savedPlan.id,
					name: savedPlan.name,
					opponentId: savedPlan.opponentId,
					updatedAt: savedPlan.updatedAt,
					slots: savedPlan.slots || []
				}));
			return output;
		}
		catch (verifyError) {
			output.status = 564;
			output.error = verifyError.message;
			return output;
		}
	},

	dualLoad: async (targetId, serverPath) => {
		const output = { data: { dual: null, fortMillWrestlers: [], opponentWrestlers: [] } };

		let eventRecord = null;
		try {
			const eventResponse = await client.get(`${ serverPath }/data/event?id=${ targetId }`);
			eventRecord = eventResponse.body.events[0];

			if (!eventRecord) {
				output.status = 565;
				output.error = "Event not found";
				return output;
			}

			const firstMatchDivision = (eventRecord.matches && eventRecord.matches[0] && (eventRecord.matches[0].division || eventRecord.matches[0].divisionConvert)) || null;
			if (firstMatchDivision) {
				eventRecord.division = firstMatchDivision;
			}
			else {
				try {
					const teamEventResponse = await client.get(`${ serverPath }/data/teamevent?eventid=${ eventRecord.id || eventRecord._id || targetId }`);
					const linkedTeamEvent = (teamEventResponse && teamEventResponse.body && teamEventResponse.body.teamEvents && teamEventResponse.body.teamEvents[0]) || null;
					if (linkedTeamEvent && linkedTeamEvent.division) {
						eventRecord.division = linkedTeamEvent.division;
					}
				}
				catch (teamEventError) {
					console.warn("Error loading linked teamevent division in dualLoad:", teamEventError.message);
				}
			}

			output.data.dual = eventRecord;
		}
		catch (error) {
			output.status = 564;
			output.error = error.message;
			return output;
		}

		const opponentTeamName = extractOpponentTeam(eventRecord);
		let opponentSchool = null;
		if (opponentTeamName) {
			try {
				const schoolResponse = await client.get(`${ serverPath }/data/school`);
				const schools = schoolResponse.body.schools || [];
				opponentSchool = schools.find(school => 
					school.lookupNames && school.lookupNames.includes(opponentTeamName.trim())
				);
			} catch (schoolError) {
				console.error(`Error searching school: ${schoolError.message}`);
			}
		}

		const wrestlersData = await getDualWrestlers(opponentSchool, serverPath);
		output.data.fortMillWrestlers = wrestlersData.fortMillWrestlers;
		output.data.opponentWrestlers = wrestlersData.opponentWrestlers;

		output.status = 200;
		return output;
	},

	dualUpload: async (imageBuffer, mimetype, serverPath, updateProgress = () => {}) => {
		const output = { data: {} };

		const extension = mimetype.split('/')[1];
		const fileName = `${Date.now()}.${extension}`;
		const filePath = path.join(process.cwd(), 'client', 'media', 'temp', fileName);

		updateProgress("SAVING_IMAGE", "Saving uploaded scoresheet image...", 0);
		try {
			fs.writeFileSync(filePath, imageBuffer);
		} catch (error) {
			output.status = 561;
			output.error = `Error saving file: ${error.message}`;
			return output;
		}

		try {
			const imageBytes = imageBuffer.toString("base64");

			const prompt = `
This image contains the visitor name at the top, as well as a table with a row for each wrestler with the wrestler score shorthand, and the match results.
Extract:
* The opponent name at the top of the sheet.
* An array of matches:
	* The weight class (use numeric standard classes: 106, 113, 120, 126, 132, 138, 144, 150, 157, 165, 175, 190, 215, 285 — always convert HWT, Hwt, or Heavyweight to "285")
	* If the result was a pin / fall (usually indicated with F)
	* An array of the two wrestlers in the match:
		* Wrestler name
		* Team (either "Fort Mill" or the extracted visitor opponent name)
		* isWinner (true if this wrestler won the match, false otherwise - sometimes can be indicated with a circle)
		* An array of wrestler's scores/actions (e.g. N4, T3, E1. Single characters or digits should be ignored)
		* Match Results (team points for the match, either 0, 3, 4, 5, or 6)
Return the data as a JSON object with:
{
  "opponent": "Opponent Name",
  "matches": [{
    "weightClass": "106",
    "isFall": true,
    "wrestlers": [{
      "name": "Wrestler Name",
      "team": "Fort Mill",
      "isWinner": true,
      "scores": ["T2", "N3"],
	  "matchResults": 3
    }, {
      "name": "Wrestler Name 2",
      "team": "Opponent Name",
      "isWinner": false,
      "scores": [],
	  "matchResults": 0
    }]
  }]
}
Do not return any other text or markup.
`;

			const url = `https://generativelanguage.googleapis.com/v1beta/models/${ config.geminiModel }:generateContent?key=${config.geminiAPIKey}`;
			const headers = { "Content-Type": "application/json" };
			const data = {
				"contents": [
					{
						"parts": [
							{ "text": prompt },
							{ "inline_data": { "mime_type": mimetype, "data": imageBytes } }
						]
					}
				]
			};

			updateProgress("GEMINI_EXTRACT", "AI Step 1 of 3: Analyzing scoresheet image with Gemini Vision...", 1);
			const response = await client.post(url).set(headers).send(data);
			const jsonResponse = response.body;

			let text = jsonResponse["candidates"][0]["content"]["parts"][0]["text"];
			text = text.replace("```json", "").replace("```", "");
			const statsData = JSON.parse(text);
			output.data.gemini = statsData;

			output.data.stats = {
				opponent: statsData.opponent,
				matches: (statsData.matches || []).map((match, matchIndex) => {
					const scores = match.wrestlers.map(wrestler => wrestler.matchResults || 0);

					return {
						matchSqlId: null,
						weightClass: normalizeDualWeightClass(match.weightClass),
						winType: match.isFall ? "F"
							: (match.wrestlers || []).map(wrestler => wrestler.name?.toLowerCase()).includes("forf") ? "FF"
							: scores.includes(3) ? "Dec"
							: scores.includes(4) ? "MD"
							: scores.includes(5) ? "TF"
							: null,
						sort: matchIndex + 1,
						wrestlers: (match.wrestlers || []).map(wrestler => {

							const scoreCounts = (wrestler.scores || []).reduce((acc, score) => {
								const prefix = score.substring(0, 1).toLowerCase();
								if (prefix === "t" || prefix === "e" || prefix === "n" || prefix === "r") {
									acc[prefix] += 1;
								}
								return acc;
							}, { t: 0, e: 0, n: 0, r: 0 });

							return {
								name: wrestler.name,
								team: wrestler.team,
								isWinner: !!wrestler.isWinner,
								takedowns: scoreCounts.t,
								escapes: scoreCounts.e,
								nearfalls: scoreCounts.n,
								reversals: scoreCounts.r
							};
						})
					}
				})
			};

			output.data.fileName = fileName;
			output.status = 200;
		} catch (error) {
			console.log(JSON.stringify(error, null, 2))
			if (isGeminiQuotaError(error)) {
				output.status = 429;
				output.error = "AI quota for the day has been exceeded";
				return output;
			}
			if (isGeminiOverloadedError(error)) {
				output.status = 503;
				output.error = "AI service is temporarily overloaded. Please try again later.";
				return output;
			}
			output.status = 562;
			output.error = `Error analyzing image: ${error.message}`;
			return output;
		}

		updateProgress("LOOKUP_SCHOOL", "Searching school database for opponent...", 1);
		let schools = [],
			opponentSchool = null;
		try {
			const clientResponse = await client.get(`${ serverPath }/data/school`);
			schools = clientResponse.body.schools;
			// First try to find the opponent school through basic string matching, ignoring case, whitespace, and non-alphanumeric characters
			opponentSchool = schools.find(school => school.name.toLowerCase().replace(/\s/g, "").replace(/[^a-z]/gi, "") == output.data.stats.opponent.toLowerCase().replace(/\s/g, "").replace(/[^a-z]/gi, ""));
		}
		catch (error) {
			output.status = 564;
			output.error = `Error loading school database: ${error.message}`;
			return output;
		}

		// If the opponent school isn't found through basic string matching, use the Gemini API to find the closest match based on the list of schools
		if (!opponentSchool) {
			try {
				updateProgress("LOOKUP_SCHOOL", "AI Step 2 of 3: Matching opponent school with Gemini...", 2);
				const prompt = `The opponent name "${ output.data.stats.opponent }" was not found in the database. 
					Based on the following list of schools, which school is the most likely match? 
					If there is no good match, return null. ${ schools.map(school => school.name).join(", ") }`;

				const url = `https://generativelanguage.googleapis.com/v1beta/models/${ config.geminiModel }:generateContent?key=${config.geminiAPIKey}`;
				const headers = { "Content-Type": "application/json" };
				const data = {
					"contents": [
						{
							"parts": [
								{ "text": prompt }
							]
						}
					]
				};

				const response = await client.post(url).set(headers).send(data);
				const jsonResponse = response.body;

				let text = jsonResponse["candidates"][0]["content"]["parts"][0]["text"];
				text = text.replace(/["']/g, "").trim();

				opponentSchool = schools.find(school => school.name.toLowerCase() == text.toLowerCase());
			} catch (error) {
				if (isGeminiQuotaError(error)) {
					output.status = 429;
					output.error = "AI quota for the day has been exceeded";
					return output;
				}
				if (isGeminiOverloadedError(error)) {
					output.status = 503;
					output.error = "AI service is temporarily overloaded. Please try again later.";
					return output;
				}
				output.status = 565;
				output.error = `Error finding opponent school: ${error.message}`;
				return output;
			}
		}

		if (opponentSchool) {
			// Load the found school
			output.data.stats.opponent = opponentSchool.name;
			output.data.stats.opponentId = opponentSchool.id;
		}

		updateProgress("LOAD_ROSTERS", "Loading wrestler team rosters for Fort Mill and opponent...", 2);
		let wrestlersData = { fortMillWrestlers: [], opponentWrestlers: [] };
		try {
			wrestlersData = await getDualWrestlers(opponentSchool, serverPath);
		}
		catch (error) {
			output.status = 566;
			output.error = `Error loading wrestler team rosters: ${error.message}`;
			return output;
		}

		const isFortMillTeam = (team) => Boolean(team && /fort mill/i.test(team.trim()));
		const fortMillOcrNameSet = new Set();
		const opponentOcrNameSet = new Set();
		(output.data.stats.matches || []).forEach(match => {
			(match.wrestlers || []).forEach(wrestler => {
				const rawName = (wrestler.name || "").trim();
				if (rawName && !/^(forfeit|forf|ff)$/i.test(rawName)) {
					if (isFortMillTeam(wrestler.team)) {
						fortMillOcrNameSet.add(rawName);
					} else {
						opponentOcrNameSet.add(rawName);
					}
				}
			});
		});
		const fortMillOcrNames = [...fortMillOcrNameSet];
		const opponentOcrNames = [...opponentOcrNameSet];

		const matchTeamWrestlers = async (ocrNames, teamRoster, teamLabel) => {
			if (ocrNames.length === 0 || teamRoster.length === 0) {
				return [];
			}

			const prompt = `Based on the following ${teamLabel} roster, which wrestler is the most likely match for each wrestler name extracted from the scoresheet?
Only match against the ${teamLabel} roster provided below. If there is no good match for a wrestler, return null for matchId. If multiple roster entries share the same name, prefer Current Season over Prior Season.
Wrestlers: ${ ocrNames.join(", ") }
${teamLabel} Roster: ${ teamRoster.map(wrestler => `${wrestler.name} (${wrestler.id}, ${wrestler.isPriorSeason ? "Prior Season" : "Current Season"})`).join(", ") }
Return the matches as a JSON array, [{ "lookup": String, "matchId": String | null }] where lookup is the exact wrestler name from Wrestlers, and matchId is the ID of the matched wrestler from the ${teamLabel} Roster (or null if no good match). Do not return any other text or markup.`;

			const url = `https://generativelanguage.googleapis.com/v1beta/models/${ config.geminiModel }:generateContent?key=${config.geminiAPIKey}`;
			const headers = { "Content-Type": "application/json" };
			const data = {
				"contents": [
					{
						"parts": [
							{ "text": prompt }
						]
					}
				]
			};

			const response = await client.post(url).set(headers).send(data);
			const jsonResponse = response.body;

			let text = jsonResponse["candidates"][0]["content"]["parts"][0]["text"];
			text = text.replace(/```json\s*/gi, "").replace(/```/g, "").trim();
			const parsedMatches = JSON.parse(text);
			return Array.isArray(parsedMatches) ? parsedMatches : [];
		};

		if (fortMillOcrNames.length > 0 || opponentOcrNames.length > 0) {
			try {
				updateProgress("GEMINI_MATCH_ROSTERS", "AI Step 3 of 3: Aligning wrestler names with database records...", 3);
				const [fortMillMatches, opponentMatches] = await Promise.all([
					matchTeamWrestlers(fortMillOcrNames, wrestlersData.fortMillWrestlers, "Fort Mill"),
					matchTeamWrestlers(opponentOcrNames, wrestlersData.opponentWrestlers, opponentSchool ? opponentSchool.name : "Opponent")
				]);

				output.data.stats.matches = (output.data.stats.matches || []).map(match => {
					return {
						...match,
						wrestlers: (match.wrestlers || []).map(wrestler => {
							const isFortMill = isFortMillTeam(wrestler.team);
							const teamMatches = isFortMill ? fortMillMatches : opponentMatches;
							const teamRoster = isFortMill ? wrestlersData.fortMillWrestlers : wrestlersData.opponentWrestlers;
							const wrestlerNameLower = (wrestler.name || "").trim().toLowerCase();
							const nameMatch = teamMatches.find(item => item && item.lookup && item.lookup.trim().toLowerCase() === wrestlerNameLower);
							const dbWrestler = nameMatch && nameMatch.matchId
								? teamRoster.find(rosterItem => String(rosterItem.id) === String(nameMatch.matchId))
								: null;

							return {
								...wrestler,
								wrestlerId: dbWrestler ? dbWrestler.id : null,
								wrestlerSqlId: dbWrestler ? dbWrestler.wrestlerSqlId : null,
								name: dbWrestler ? dbWrestler.name : wrestler.name,
								rating: dbWrestler ? dbWrestler.rating : null,
								deviation: dbWrestler ? dbWrestler.deviation : null
							};
						})
					};
				});
			} catch (error) {
				if (isGeminiQuotaError(error)) {
					output.status = 429;
					output.error = "AI quota for the day has been exceeded";
					return output;
				}
				if (isGeminiOverloadedError(error)) {
					output.status = 503;
					output.error = "AI service is temporarily overloaded. Please try again later.";
					return output;
				}
				output.status = 568;
				output.error = `Error matching wrestlers: ${error.message}`;
				return output;
			}
		}

		updateProgress("FINALIZE_DATA", "Finalizing & loading whiteboard...", 3);
		return output;
	},
	
	dualSave: async (eventRecord, serverPath) => {
		const output = {};

		try {
			let resolvedDivision = (eventRecord && eventRecord.division)
				|| (eventRecord && Array.isArray(eventRecord.matches) && eventRecord.matches.find(match => match && match.division)?.division)
				|| null;
			if (!resolvedDivision && eventRecord && eventRecord.id) {
				try {
					const existingTeamEventRes = await client.get(`${ serverPath }/data/teamevent?eventid=${ eventRecord.id }`);
					const existingTeamEvent = (existingTeamEventRes && existingTeamEventRes.body && existingTeamEventRes.body.teamEvents && existingTeamEventRes.body.teamEvents[0]) || null;
					if (existingTeamEvent && existingTeamEvent.division) {
						resolvedDivision = existingTeamEvent.division;
					}
				} catch (divisionLookupError) {
					console.warn("Error resolving linked teamevent division in dualSave:", divisionLookupError.message);
				}
			}
			const fallbackDivision = resolvedDivision || "Varsity";

			// Look up wrestlers referenced in the dual matches to enrich their SQL ID, rating, and deviation
			if (eventRecord && Array.isArray(eventRecord.matches)) {
				const resolvedOpponentTeam = extractOpponentTeam({ name: eventRecord.name, opponent: eventRecord.opponent });
				for (const match of eventRecord.matches) {
					if (match && match.weightClass !== undefined && match.weightClass !== null) {
						match.weightClass = normalizeDualWeightClass(match.weightClass);
					}
					if (match && !match.division) {
						match.division = fallbackDivision;
					}
					if (resolvedOpponentTeam && match && Array.isArray(match.wrestlers)) {
						for (const wrestler of match.wrestlers) {
							if (wrestler && (!wrestler.team || !/fort mill/i.test(String(wrestler.team).trim()))) {
								wrestler.team = resolvedOpponentTeam;
							}
						}
					}
				}

				const wrestlerIds = eventRecord.matches
					.filter(match => match.wrestlers && match.wrestlers.length > 0)
					.flatMap(match => match.wrestlers.filter(wrestler => wrestler.wrestlerId).map(wrestler => wrestler.wrestlerId))

				if (wrestlerIds.length > 0) {
					const uniqueWrestlerIds = [...new Set(wrestlerIds)];
					const wrestlerResponse = await client.get(`${ serverPath }/data/wrestler?ids=${ JSON.stringify(uniqueWrestlerIds) }`);
					const dbWrestlers = (wrestlerResponse.body && wrestlerResponse.body.wrestlers) || [];

					// Index fetched wrestler records by their MongoDB ID for quick lookup
					const wrestlerMap = new Map();
					for (const dbWrestler of dbWrestlers) {
						if (dbWrestler.id) {
							wrestlerMap.set(String(dbWrestler.id), dbWrestler);
						}
						if (dbWrestler._id) {
							wrestlerMap.set(String(dbWrestler._id), dbWrestler);
						}
					}

					// Populate wrestlerSqlId, rating, and deviation on each match's wrestler entry
					for (const match of eventRecord.matches) {
						if (Array.isArray(match.wrestlers)) {
							for (const wrestler of match.wrestlers) {
								const wrestlerId = wrestler.wrestlerId || wrestler.id;
								if (wrestlerId && wrestlerMap.has(String(wrestlerId))) {
									const dbWrestler = wrestlerMap.get(String(wrestlerId));
									const sqlId = dbWrestler.sqlId !== undefined ? dbWrestler.sqlId : dbWrestler.wrestlerSqlId;
									if (sqlId !== undefined && sqlId !== null) {
										wrestler.wrestlerSqlId = sqlId;
									}
									if (wrestler.rating === undefined && dbWrestler.rating !== undefined) {
										wrestler.rating = dbWrestler.rating;
									}
									if (wrestler.deviation === undefined && dbWrestler.deviation !== undefined) {
										wrestler.deviation = dbWrestler.deviation;
									}
								}
							}
						}
					}
				}
			}

			// Save the dual event record and resolve its event ID
			const clientResponse = await client.post(`${ serverPath }/data/event`).send({ event: eventRecord }).then();
			const dualId = (clientResponse.body && clientResponse.body.id) ? String(clientResponse.body.id) : (eventRecord && eventRecord.id ? String(eventRecord.id) : null);

			// Synchronize corresponding records in the wrestlerevents collection
			if (dualId) {
				let storedEvent = null;
				if (!eventRecord || eventRecord.sqlId === undefined || eventRecord.sqlId === null || !eventRecord.date || !eventRecord.name || !eventRecord.state) {
					const storedEventResponse = await client.get(`${ serverPath }/data/event?id=${ dualId }`);
					storedEvent = (storedEventResponse && storedEventResponse.body && storedEventResponse.body.events && storedEventResponse.body.events[0]) || null;
				}

				const resolvedEventSqlId = (eventRecord && eventRecord.sqlId !== undefined && eventRecord.sqlId !== null)
					? eventRecord.sqlId
					: (storedEvent && storedEvent.sqlId !== undefined && storedEvent.sqlId !== null ? storedEvent.sqlId : null);

				// Fetch existing wrestlerevent records linked to this dual via systemId
				const existingEventsResponse = await client.get(`${ serverPath }/data/wrestlerevent?systemid=${ dualId }`);
				const existingWrestlerEvents = (existingEventsResponse && existingEventsResponse.body && existingEventsResponse.body.wrestlerEvents)
					? [...existingEventsResponse.body.wrestlerEvents]
					: [];

				// Also merge any existing wrestlerevent records linked via sqlId if present
				if (resolvedEventSqlId !== null) {
					const existingBySqlResponse = await client.get(`${ serverPath }/data/wrestlerevent?sqlid=${ resolvedEventSqlId }`);
					const sqlWrestlerEvents = (existingBySqlResponse && existingBySqlResponse.body && existingBySqlResponse.body.wrestlerEvents) || [];
					const seenIds = new Set(existingWrestlerEvents.map(record => String(record.id || record._id)));
					for (const sqlRecord of sqlWrestlerEvents) {
						const recordId = String(sqlRecord.id || sqlRecord._id);
						if (!seenIds.has(recordId)) {
							existingWrestlerEvents.push(sqlRecord);
							seenIds.add(recordId);
						}
					}
				}

				// Resolve event-level metadata, falling back to stored event or existing wrestlerevent values when not in the payload
				const fallbackExisting = existingWrestlerEvents.length > 0 ? existingWrestlerEvents[0] : null;
				const eventSqlId = resolvedEventSqlId !== null
					? resolvedEventSqlId
					: (fallbackExisting && fallbackExisting.sqlId !== undefined ? fallbackExisting.sqlId : null);
				const eventState = (eventRecord && eventRecord.state) || (storedEvent && storedEvent.state) || (fallbackExisting && fallbackExisting.locationState) || "SC";
				const eventSystem = (eventRecord && eventRecord.eventSystem) || (storedEvent && storedEvent.eventSystem) || (fallbackExisting && fallbackExisting.eventSystem) || "WrestlingPortal";
				const eventDate = (eventRecord && eventRecord.date) || (storedEvent && storedEvent.date) || (fallbackExisting && fallbackExisting.date) || null;
				const eventName = (eventRecord && eventRecord.name) || (storedEvent && storedEvent.name) || (fallbackExisting && fallbackExisting.name) || null;

				// Build the target wrestlerevent payloads keyed by wrestlerId
				const desiredByWrestlerId = new Map();
				const matches = (eventRecord && Array.isArray(eventRecord.matches)) ? eventRecord.matches : [];

				for (let matchIndex = 0; matchIndex < matches.length; matchIndex++) {
					const match = matches[matchIndex];
					if (!Array.isArray(match.wrestlers)) {
						continue;
					}

					const matchDivision = match.division || fallbackDivision;

					for (const wrestler of match.wrestlers) {
						// Skip forfeits or unlinked wrestlers without a wrestlerId
						const rawWrestlerId = wrestler.wrestlerId || wrestler.id;
						if (!rawWrestlerId) {
							continue;
						}

						const wrestlerIdStr = String(rawWrestlerId);
						const opponent = match.wrestlers.find(item => item !== wrestler) || null;

						// Map match details and individual scoring stats for this wrestler
						const wrestlerMatch = {
							sqlId: match.matchSqlId !== undefined ? match.matchSqlId : (match.sqlId !== undefined ? match.sqlId : null),
							division: matchDivision,
							weightClass: match.weightClass || null,
							round: match.roundName !== undefined ? match.roundName : (match.round !== undefined ? match.round : null),
							videoUrl: match.videoUrl || null,
							vs: opponent ? (opponent.name || null) : null,
							vsTeam: opponent ? (opponent.team || null) : null,
							vsSqlId: opponent && opponent.wrestlerSqlId !== undefined ? opponent.wrestlerSqlId : null,
							vsRating: opponent && opponent.rating !== undefined ? opponent.rating : null,
							vsDeviation: opponent && opponent.deviation !== undefined ? opponent.deviation : null,
							isWinner: Boolean(wrestler.isWinner),
							winType: match.winType || null,
							sort: match.sort !== undefined ? match.sort : matchIndex,
							takedowns: Number(wrestler.takedowns) || 0,
							escapes: Number(wrestler.escapes) || 0,
							nearfalls: Number(wrestler.nearfalls) || 0,
							reversals: Number(wrestler.reversals) || 0
						};

						// Create or append to the wrestler's wrestlerevent entry for this dual
						if (!desiredByWrestlerId.has(wrestlerIdStr)) {
							desiredByWrestlerId.set(wrestlerIdStr, {
								wrestlerId: wrestlerIdStr,
								wrestlerSqlId: wrestler.wrestlerSqlId !== undefined ? wrestler.wrestlerSqlId : null,
								eventSystem: eventSystem,
								systemId: dualId,
								sqlId: eventSqlId,
								date: eventDate,
								name: eventName,
								team: wrestler.team || null,
								locationState: eventState,
								seed: wrestler.seed !== undefined ? wrestler.seed : null,
								division: matchDivision,
								weightClass: match.weightClass || null,
								matches: [wrestlerMatch]
							});
						}
						else {
							desiredByWrestlerId.get(wrestlerIdStr).matches.push(wrestlerMatch);
						}
					}
				}

				// Partition existing wrestlerevents into records to update vs records to delete (removed wrestlers or duplicates)
				const existingByWrestlerId = new Map();
				const recordsToDelete = [];

				for (const existingRecord of existingWrestlerEvents) {
					const existingWrestlerId = existingRecord.wrestlerId ? String(existingRecord.wrestlerId) : null;
					if (existingWrestlerId && desiredByWrestlerId.has(existingWrestlerId) && !existingByWrestlerId.has(existingWrestlerId)) {
						existingByWrestlerId.set(existingWrestlerId, existingRecord);
					}
					else {
						recordsToDelete.push(existingRecord);
					}
				}

				// Save new wrestlerevent records and update existing ones with latest scores and match fields
				for (const [wrestlerIdStr, wrestlerEventPayload] of desiredByWrestlerId.entries()) {
					if (existingByWrestlerId.has(wrestlerIdStr)) {
						const existingRecord = existingByWrestlerId.get(wrestlerIdStr);
						wrestlerEventPayload.id = existingRecord.id || existingRecord._id;
						if (wrestlerEventPayload.sqlId === null && existingRecord.sqlId !== undefined && existingRecord.sqlId !== null) {
							wrestlerEventPayload.sqlId = existingRecord.sqlId;
						}
						if (wrestlerEventPayload.wrestlerSqlId === null && existingRecord.wrestlerSqlId !== undefined && existingRecord.wrestlerSqlId !== null) {
							wrestlerEventPayload.wrestlerSqlId = existingRecord.wrestlerSqlId;
						}
					}

					await client.post(`${ serverPath }/data/wrestlerevent`).send({ wrestlerEvent: wrestlerEventPayload }).then();
				}

				// Delete wrestlerevent records for wrestlers no longer in the dual event
				for (const recordToDelete of recordsToDelete) {
					const deleteId = recordToDelete.id || recordToDelete._id;
					if (deleteId) {
						await client.delete(`${ serverPath }/data/wrestlerevent?id=${ deleteId }`).then();
					}
				}

				// Sync linked teamevents date, startTime, and name
				try {
					const teamEventResponse = await client.get(`${ serverPath }/data/teamevent?eventid=${ dualId }`);
					const linkedTeamEvents = (teamEventResponse && teamEventResponse.body && teamEventResponse.body.teamEvents) || [];
					for (const linkedTeamEvent of linkedTeamEvents) {
						const teamEventUpdate = { id: linkedTeamEvent.id || linkedTeamEvent._id };
						if (eventDate) {
							teamEventUpdate.date = eventDate;
							const formattedStartTime = formatStartTimeFromIso(eventDate);
							if (formattedStartTime) {
								teamEventUpdate.startTime = formattedStartTime;
							}
						}
						if (eventName) {
							teamEventUpdate.name = eventName;
						}
						if (resolvedDivision) {
							teamEventUpdate.division = resolvedDivision;
						}
						if (Object.keys(teamEventUpdate).length > 1) {
							await client.post(`${ serverPath }/data/teamevent`).send({ teamEvent: teamEventUpdate }).then();
						}
					}
				}
				catch (teamEventSyncError) {
					console.warn("Error syncing teamEvent in dualSave:", teamEventSyncError.message);
				}
			}
			
			output.status = 200;
			output.data = { dualId: clientResponse.body.id };
			return output;
		}
		catch (error) {
			output.status = 561;
			output.error = error.message;
			return output;
		}

	},

	dualDelete: async (targetId, serverPath) => {
		const output = {};

		try {
			const clientResponse = await client.get(`${ serverPath }/data/event?id=${ targetId }`);
			const eventRecord = (clientResponse.body.events && clientResponse.body.events.length > 0) ? clientResponse.body.events[0] : null;
			
			if (eventRecord && eventRecord.imagePath) {
				const imageFilePath = path.join(process.cwd(), 'client', 'media', 'temp', eventRecord.imagePath);
				if (fs.existsSync(imageFilePath)) {
					await fs.promises.unlink(imageFilePath);
				}
			}
		}
		catch (error) {
			output.status = 561;
			output.error = error.message;
			return output;
		}

		try {
			await client.delete(`${ serverPath }/data/event?id=${ targetId }`).then();
		}
		catch (error) {
			output.status = 562;
			output.error = error.message;
			return output;
		}

		let teamEvent = null;
		try {
			const clientResponse = await client.get(`${ serverPath }/data/teamevent?eventid=${ targetId }`).then();
			teamEvent = clientResponse.body.teamEvents[0];
		}
		catch (error) {
			output.status = 563;
			output.error = error.message;
			return output;
		}

		if (teamEvent) {
			try {
				await client.delete(`${ serverPath }/data/teamevent?id=${ teamEvent.id }`).then();
			}
			catch (error) {
				output.status = 564;
				output.error = error.message;
				return output;
			}
		}

		output.status = 200;
		output.data = { status: "ok" }
		return output;
	},

	eventDetailsLoad: async (eventId, sqlId, serverPath) => {
		const output = { data: {} };
		try {
			let eventResponse = null;
			if (eventId) {
				eventResponse = await client.get(`${ serverPath }/data/event?id=${ eventId }`);
			}
			else if (sqlId) {
				eventResponse = await client.get(`${ serverPath }/data/event?sqlid=${ sqlId }`);
			}
			
			if (eventResponse.body.events && eventResponse.body.events.length > 0) {
				const event = eventResponse.body.events[0];
				
				// 4. Extract team names
				const teamNames = [...new Set(event.matches.flatMap(match => match.wrestlers.map(wrestler => wrestler.team)))]

				// 5. Query schools matching team names
				let familiarTeams = [];
				if (teamNames.length > 0) {
					try {
						const schoolResponse = await client.post(`${ serverPath }/data/event`).send({ names: teamNames });
						const schools = schoolResponse.body.schools || [];

						const schoolNamesSet = new Set();
						schools.forEach(school => {
							if (school.name) schoolNamesSet.add(school.name.toLowerCase().trim());
							if (school.lookupNames) {
								school.lookupNames.forEach(name => {
									if (name) schoolNamesSet.add(name.toLowerCase().trim());
								});
							}
						});

						familiarTeams = teamNames.filter(teamName => schoolNamesSet.has(teamName.toLowerCase().trim()));
					} catch (error) {
						console.error("API error fetching schools in eventDetailsLoad:", error);
					}
				}
				event.familiarTeams = familiarTeams;

				output.data.event = event;
				output.status = 200;
			} else {
				output.status = 404;
				output.error = "Event not found";
			}
		} catch (error) {
			output.status = 500;
			output.error = error.message;
		}
		return output;
	},

	teamscheduleSave: async (teamEvent, opponentName, serverPath) => {
		const output = {};

		// Extract unshifted date string YYYY-MM-DD
		let dateFormatted = "";
		if (teamEvent.date) {
			const dateString = String(teamEvent.date).trim();
			const matchPattern = dateString.match(/^(\d{4})-(\d{2})-(\d{2})/);
			if (matchPattern) {
				dateFormatted = `${matchPattern[1]}-${matchPattern[2]}-${matchPattern[3]}`;
			} else {
				const dateObject = new Date(teamEvent.date);
				const yearValue = dateObject.getUTCFullYear();
				const monthValue = String(dateObject.getUTCMonth() + 1).padStart(2, '0');
				const dayValue = String(dateObject.getUTCDate()).padStart(2, '0');
				dateFormatted = `${yearValue}-${monthValue}-${dayValue}`;
			}
		}

		let hoursFormatted = "00";
		let minutesFormatted = "00";
		if (teamEvent.startTime) {
			const [timePart, periodModifier] = teamEvent.startTime.split(' ');
			let [hourPart, minutePart] = timePart.split(':');
			let hourNumber = parseInt(hourPart, 10);
			if (periodModifier === 'PM' && hourNumber < 12) hourNumber += 12;
			if (periodModifier === 'AM' && hourNumber === 12) hourNumber = 0;
			hoursFormatted = String(hourNumber).padStart(2, '0');
			minutesFormatted = String(minutePart || "00").padStart(2, '0');
		}

		const combinedDateTime = dateFormatted ? `${dateFormatted}T${hoursFormatted}:${minutesFormatted}:00.000Z` : null;
		if (combinedDateTime) {
			teamEvent.date = combinedDateTime;
		}

		// Orchestrate Dual creation if this is a new Dual teamEvent
		if (teamEvent.eventType === "Dual" && !teamEvent.id && !teamEvent.eventId) {
			try {
				const eventRecord = {
					sqlId: null,
					eventSystem: "WrestlingPortal",
					eventType: "Dual",
					name: teamEvent.name || "Fort Mill vs " + (opponentName || ""),
					date: combinedDateTime,
					location: teamEvent.location || null,
					state: "SC",
					matches: [],
					imagePath: null
				};
				const saveEventResponse = await client.post(`${ serverPath }/data/event`).send({ event: eventRecord });
				const newEventId = saveEventResponse.body?.id;

				if (!newEventId) {
					throw new Error("Failed to create event record");
				}

				teamEvent.eventId = newEventId;
			} catch (error) {
				output.status = 562;
				output.error = `Error orchestrating dual creation: ${error.message}`;
				return output;
			}
		}

		// Save the teamEvent record
		try {
			const saveResponse = await client.post(`${ serverPath }/data/teamevent`).send({ teamEvent: teamEvent });
			output.status = saveResponse.status;
			output.data = saveResponse.body;

			if (teamEvent.eventType === "Dual" && teamEvent.id && teamEvent.eventId) {
				try {
					const linkedEventResponse = await client.get(`${ serverPath }/data/event?id=${ teamEvent.eventId }`);
					const linkedEvent = (linkedEventResponse && linkedEventResponse.body && linkedEventResponse.body.events && linkedEventResponse.body.events[0]) || null;

					if (linkedEvent && linkedEvent.eventSystem === "WrestlingPortal") {
						const eventUpdate = {
							id: linkedEvent.id || teamEvent.eventId,
							date: combinedDateTime || teamEvent.date || linkedEvent.date,
							name: teamEvent.name || linkedEvent.name,
							location: teamEvent.location !== undefined ? teamEvent.location : linkedEvent.location
						};
						const resolvedOpponentTeam = extractOpponentTeam({ name: eventUpdate.name });
						if (Array.isArray(linkedEvent.matches) && linkedEvent.matches.length > 0 && (teamEvent.division || resolvedOpponentTeam)) {
							eventUpdate.matches = linkedEvent.matches.map(match => {
								const updatedMatch = {
									...match,
									...(teamEvent.division ? { division: teamEvent.division } : {})
								};
								if (resolvedOpponentTeam && Array.isArray(match.wrestlers)) {
									updatedMatch.wrestlers = match.wrestlers.map(wrestler => {
										const isFortMill = wrestler && wrestler.team && /fort mill/i.test(String(wrestler.team).trim());
										return isFortMill ? wrestler : { ...wrestler, team: resolvedOpponentTeam };
									});
								}
								return updatedMatch;
							});
						}
						await client.post(`${ serverPath }/data/event`).send({ event: eventUpdate });

						const linkedWrestlerEventsResponse = await client.get(`${ serverPath }/data/wrestlerevent?systemid=${ teamEvent.eventId }`);
						const linkedWrestlerEvents = (linkedWrestlerEventsResponse && linkedWrestlerEventsResponse.body && linkedWrestlerEventsResponse.body.wrestlerEvents) || [];
						for (const linkedWrestlerEvent of linkedWrestlerEvents) {
							const isFortMillWrestler = /fort mill/i.test(String(linkedWrestlerEvent.team || "").trim());
							const wrestlerEventUpdate = {
								id: linkedWrestlerEvent.id || linkedWrestlerEvent._id,
								date: eventUpdate.date,
								name: eventUpdate.name
							};
							if (resolvedOpponentTeam && !isFortMillWrestler) {
								wrestlerEventUpdate.team = resolvedOpponentTeam;
							}
							if (teamEvent.division) {
								wrestlerEventUpdate.division = teamEvent.division;
							}
							if (Array.isArray(linkedWrestlerEvent.matches) && (teamEvent.division || (resolvedOpponentTeam && isFortMillWrestler))) {
								wrestlerEventUpdate.matches = linkedWrestlerEvent.matches.map(match => ({
									...match,
									...(teamEvent.division ? { division: teamEvent.division } : {}),
									...(resolvedOpponentTeam && isFortMillWrestler ? { vsTeam: resolvedOpponentTeam } : {})
								}));
							}
							await client.post(`${ serverPath }/data/wrestlerevent`).send({
								wrestlerEvent: wrestlerEventUpdate
							});
						}
					}
				}
				catch (linkedSyncError) {
					console.warn("Error syncing linked event/wrestlerevents in teamscheduleSave:", linkedSyncError.message);
				}
			}
		} catch (error) {
			output.status = 562;
			output.error = error.message;
		}
		return output;
	},

	teamscheduleDelete: async (recordId, serverPath) => {
		const output = {};
		try {
			const deleteResponse = await client.delete(`${ serverPath }/data/teamevent?id=${ recordId }`);
			output.status = deleteResponse.status;
			output.data = deleteResponse.body;
		} catch (error) {
			output.status = 562;
			output.error = error.message;
		}
		return output;
	},

	dualReportLoad: async (seasonName, serverPath) => {
		const output = { data: { events: [], seasonName: "", hasPreviousSeasonData: false } };

		let startYear;
		if (seasonName && /^\d{2}-\d{2}$/.test(seasonName)) {
			const startYearShort = parseInt(seasonName.split("-")[0], 10);
			startYear = 2000 + startYearShort;
		} else {
			const todayDate = new Date();
			const currentCalendarYear = todayDate.getFullYear();
			startYear = todayDate.getMonth() >= 8 ? currentCalendarYear : currentCalendarYear - 1;
		}
		const endYear = startYear + 1;
		
		const startDate = `${startYear}-09-01`;
		const endDate = `${endYear}-08-31`;
		const prevSeasonStart = `${startYear - 1}-09-01`;
		const prevSeasonEnd = `${startYear}-08-31`;
		
		const shortStart = startYear.toString().slice(-2);
		const shortEnd = endYear.toString().slice(-2);
		output.data.seasonName = `${shortStart}-${shortEnd}`;

		let eventIds = [];
		const divisionByEventId = new Map();
		try {
			const clientResponse = await client.get(`${ serverPath }/data/teamevent?eventtype=Dual&startdate=${prevSeasonStart}&enddate=${endDate}`);
			const teamEvents = clientResponse.body.teamEvents || [];
			eventIds = teamEvents.map(teamEvent => teamEvent.eventId);
			teamEvents.forEach(teamEvent => {
				if (teamEvent && teamEvent.eventId && teamEvent.division) {
					divisionByEventId.set(String(teamEvent.eventId), teamEvent.division);
				}
			});
		}
		catch (error) {
			output.status = 561;
			output.error = error.message;
			return output;
		}

		try {
			const clientResponse = await client.get(`${ serverPath }/data/event?ids=${ encodeURIComponent(JSON.stringify(eventIds)) }`);
			const allSeasonEvents = clientResponse.body.events || [];

			output.data.events = allSeasonEvents
				.filter(event => new Date(event.date) >= new Date(startDate) && event.date <= endDate)
				.map(event => {
					const eventIdStr = String(event.id || event._id || "");
					const firstMatchDivision = (event.matches && event.matches[0] && (event.matches[0].division || event.matches[0].divisionConvert)) || null;
					return {
						...event,
						division: firstMatchDivision || divisionByEventId.get(eventIdStr) || event.division || "Varsity"
					};
				});
			output.data.hasPreviousSeasonData = allSeasonEvents.filter(event => new Date(event.date) <= new Date(prevSeasonEnd)).length > 0;
		}
		catch (error) {
			output.status = 562;
			output.error = error.message;
			return output;
		}
		
		output.status = 200;
		return output;
	},

	teamWeightClassLoad: async (seasonName, serverPath) => {
		const output = { data: { wrestlers: [], seasonName: "", hasPreviousSeasonData: false } };

		let startYear;
		if (seasonName && /^\d{2}-\d{2}$/.test(seasonName)) {
			const startYearShort = parseInt(seasonName.split("-")[0], 10);
			startYear = 2000 + startYearShort;
		} else {
			const todayDate = new Date();
			const currentCalendarYear = todayDate.getFullYear();
			startYear = todayDate.getMonth() >= 8 ? currentCalendarYear : currentCalendarYear - 1;
		}
		const endYear = startYear + 1;
		
		const startDate = `${startYear}-11-01`;
		const endDate = `${endYear}-03-01`;
		const prevSeasonStart = `${startYear - 1}-11-01`;
		const prevSeasonEnd = `${startYear}-03-01`;
		
		const shortStart = startYear.toString().slice(-2);
		const shortEnd = endYear.toString().slice(-2);
		output.data.seasonName = `${shortStart}-${shortEnd}`;

		try {
			const wrestlerResponse = await client.get(`${ serverPath }/data/wrestler?teamname=${ encodeURIComponent("Fort Mill") }&state=SC`);
			const fetchedWrestlers = wrestlerResponse.body.wrestlers || [];

			const seasonStartWindow = new Date(`${startDate}T00:00:00`);
			const seasonEndWindow = new Date(`${endDate}T23:59:59`);

			const eligibleWrestlers = fetchedWrestlers.filter(wrestlerItem => 
				wrestlerItem.lastEvent && wrestlerItem.lastEvent.date && new Date(wrestlerItem.lastEvent.date) >= seasonStartWindow
				);

			const wrestlerIdentifiers = eligibleWrestlers.map(wrestlerItem => wrestlerItem.id);
			if (wrestlerIdentifiers.length === 0) {
				output.status = 200;
				return output;
			}

			const wrestlerEventsResponse = await client.get(`${ serverPath }/data/wrestlerevent?startdate=${prevSeasonStart}&enddate=${endDate}&wrestlerids=${ encodeURIComponent(JSON.stringify(wrestlerIdentifiers)) }`);
			const rawWrestlerEvents = wrestlerEventsResponse.body.wrestlerEvents || [];

			const eventsByWrestlerId = {};
			rawWrestlerEvents.forEach(event => {
				const targetWrestlerId = event.wrestlerId;
				if (!eventsByWrestlerId[targetWrestlerId]) {
					eventsByWrestlerId[targetWrestlerId] = [];
				}
				eventsByWrestlerId[targetWrestlerId].push(event);
			});

			output.data.wrestlers = eligibleWrestlers.map(wrestlerItem => ({
				id: wrestlerItem.id,
				sqlId: wrestlerItem.sqlId,
				name: wrestlerItem.name,
				rating: wrestlerItem.rating,
				deviation: wrestlerItem.deviation,
				states: wrestlerItem.states,
				searchTeams: wrestlerItem.searchTeams,
				lastEvent: wrestlerItem.lastEvent,
				lastWeightClass: wrestlerItem.lastWeightClass,
				events: (eventsByWrestlerId[wrestlerItem.id] || []).filter(event => new Date(event.date) >= seasonStartWindow && new Date(event.date) <= seasonEndWindow)
			}));

			output.data.hasPreviousSeasonData = rawWrestlerEvents.some(event => {
				const eventDate = new Date(event.date);
				return eventDate <= new Date(`${prevSeasonEnd}T23:59:59`);
			});
		}
		catch (error) {
			output.status = 562;
			output.error = error.message;
			return output;
		}
		
		output.status = 200;
		return output;
	},

	tournamentLineupLoad: async (serverPath) => {
		const WEIGHT_CLASSES = ["106", "113", "120", "126", "132", "138", "144", "150", "157", "165", "175", "190", "215", "285"];
		const ORDINALS = ["", "1st", "2nd", "3rd", "4th", "5th", "6th", "7th", "8th"];
		const extractStandardWeightClass = (rawWeightClass) => {
			if (!rawWeightClass) return null;
			if (/\b(?:hwt|hvwt|heavy\s*weight)\b/i.test(rawWeightClass.toString())) return "285";
			const weightMatch = rawWeightClass.toString().match(/(?:^|\D)(106|113|120|126|132|138|144|150|157|165|175|190|215|285)(?:\D|$)/);
			return weightMatch ? weightMatch[1] : null;
		};

		// --- Current Season & Two-Season Roster Window ---
		const todayDate = new Date();
		const startYear = todayDate.getMonth() >= 8 ? todayDate.getFullYear() : todayDate.getFullYear() - 1;
		const endYear = startYear + 1;
		const seasonName = `${startYear.toString().slice(-2)}-${endYear.toString().slice(-2)}`;
		const seasonStartWindow = new Date(`${startYear}-11-01T00:00:00`);
		const seasonEndWindow = new Date(`${endYear}-03-01T23:59:59`);
		const rosterCutoffWindow = new Date(`${startYear - 1}-11-01T00:00:00`);

		const output = { data: { seasonName, schools: [], wrestlers: [], autoFillLineup: {} } };
		WEIGHT_CLASSES.forEach((weightClass) => {
			output.data.autoFillLineup[weightClass] = "";
		});

		try {
			// --- Fetch Fort Mill Wrestlers Active This Season or Last Season & Participating Schools List ---
			const [wrestlerResponse, schoolResponse] = await Promise.all([
				client.get(`${ serverPath }/data/wrestler?teamname=${ encodeURIComponent("Fort Mill") }&state=SC`),
				client.get(`${ serverPath }/data/school`)
			]);

			output.data.schools = (schoolResponse.body.schools || [])
				.filter((school) => !/^fort mill$/i.test((school.name || "").trim()))
				.map((school) => ({
					id: school.id,
					name: school.name,
					classification: school.classification,
					region: school.region
				}));

			const inStateSchoolNames = new Set();
			(schoolResponse.body.schools || []).forEach((school) => {
				const candidateNames = [
					school.name,
					school.searchName,
					...(Array.isArray(school.lookupNames) ? school.lookupNames : [])
				];
				candidateNames.forEach((rawName) => {
					const normalizedName = String(rawName || "").trim().toLowerCase();
					if (normalizedName) {
						inStateSchoolNames.add(normalizedName);
					}
				});
			});

			const fetchedWrestlers = wrestlerResponse.body.wrestlers || [];

			const eligibleWrestlers = fetchedWrestlers.filter((wrestlerItem) =>
				wrestlerItem.lastEvent && wrestlerItem.lastEvent.date && new Date(wrestlerItem.lastEvent.date) >= rosterCutoffWindow
			);

			const wrestlerIdentifiers = eligibleWrestlers.map((wrestlerItem) => wrestlerItem.id);
			if (wrestlerIdentifiers.length === 0) {
				output.status = 200;
				return output;
			}

			// --- Parallel Fetch: Career Events, Active Parent Emails (Grade Fallback) ---
			const [wrestlerEventsResponse, parentEmailResponse] = await Promise.all([
				client.post(`${ serverPath }/data/wrestlereventget`).send({ wrestlerIds: wrestlerIdentifiers }),
				client.get(`${ serverPath }/data/parentemail?status=active`).catch(() => ({ body: { parentEmails: [] } }))
			]);

			const rawWrestlerEvents = wrestlerEventsResponse.body.wrestlerEvents || [];

			const parentGradeByName = {};
			(parentEmailResponse.body.parentEmails || []).forEach((parentRecord) => {
				(parentRecord.wrestlers || []).forEach((childItem) => {
					const normalizedChildName = (childItem.name || "").trim().toLowerCase();
					const childGrade = childItem.grade ? String(childItem.grade).trim() : "";
					if (normalizedChildName && childGrade && !parentGradeByName[normalizedChildName]) {
						parentGradeByName[normalizedChildName] = childGrade;
					}
				});
			});

			// --- Group Career Events by Wrestler ID ---
			const eventsByWrestlerId = {};
			rawWrestlerEvents.forEach((eventItem) => {
				const targetWrestlerId = String(eventItem.wrestlerId || "");
				if (!eventsByWrestlerId[targetWrestlerId]) {
					eventsByWrestlerId[targetWrestlerId] = [];
				}
				eventsByWrestlerId[targetWrestlerId].push(eventItem);
			});

			// --- Build Seeding Profiles & Current-Season Varsity Weight Class Points ---
			const profiles = eligibleWrestlers.map((wrestlerItem) => {
				const wrestlerId = String(wrestlerItem.id);
				const wrestlerName = (wrestlerItem.name || "").trim() || "Unknown Wrestler";

				// Grade normalization (wrestlers.grade with parentemails fallback)
				const rawGrade = (wrestlerItem.grade && String(wrestlerItem.grade).trim())
					|| parentGradeByName[wrestlerName.toLowerCase()]
					|| "";
				let formattedGrade = "—";
				if (rawGrade) {
					if (/redshirt/i.test(rawGrade)) {
						formattedGrade = rawGrade;
					} else if (/^9(th)?$|freshman/i.test(rawGrade)) {
						formattedGrade = "9th";
					} else if (/^10(th)?$|sophomore/i.test(rawGrade)) {
						formattedGrade = "10th";
					} else if (/^11(th)?$|junior/i.test(rawGrade)) {
						formattedGrade = "11th";
					} else if (/^12(th)?$|senior/i.test(rawGrade)) {
						formattedGrade = "12th";
					} else if (/^(6|7|8)(th)?$/i.test(rawGrade)) {
						const gradeNumber = rawGrade.match(/\d+/)?.[0];
						formattedGrade = gradeNumber ? `${gradeNumber}th` : rawGrade;
					} else {
						formattedGrade = rawGrade;
					}
				}

				let careerWins = 0;
				let careerLosses = 0;
				let seasonWins = 0;
				let seasonLosses = 0;
				let inStateWins = 0;
				let inStateLosses = 0;
				const stateQualifierYearsSet = new Set();
				const statePlacementsByYear = {};
				const tournamentPlacements = [];
				const seasonWeightStats = {};

				const wrestlerEvents = eventsByWrestlerId[wrestlerId] || [];
				wrestlerEvents.forEach((eventItem) => {
					if (!eventItem || !eventItem.date) return;

					let eventDate = null;
					const isoDateMatch = eventItem.date.toString().trim().match(/^(\d{4})-(\d{2})-(\d{2})/);
					if (isoDateMatch) {
						eventDate = new Date(parseInt(isoDateMatch[1], 10), parseInt(isoDateMatch[2], 10) - 1, parseInt(isoDateMatch[3], 10), 12, 0, 0);
					} else {
						eventDate = new Date(eventItem.date);
					}
					if (!eventDate || isNaN(eventDate.getTime())) return;

					const eventMatches = Array.isArray(eventItem.matches) ? eventItem.matches : [];
					if (eventMatches.length === 0) return;

					// Varsity event check: solely based on divisionConvert on one of the matches
					const firstMatchWithDivisionConvert = eventMatches.find((matchItem) => matchItem && matchItem.divisionConvert);
					const eventDivision = firstMatchWithDivisionConvert ? String(firstMatchWithDivisionConvert.divisionConvert).trim() : "";
					const isVarsityEvent = eventDivision === "Varsity";

					// State Championship event check (inline)
					const eventName = String(eventItem.name || "").trim();
					const eventYear = eventDate.getFullYear();
					const eventMonth = eventDate.getMonth();
					const eventDay = eventDate.getDate();
					const isPostseasonWindow = eventMonth === 1 || (eventMonth === 2 && eventDay <= 15);
					const isStateName = /schsl.*state|state\s+(championship|tournament)/i.test(eventName);
					const isExcludedStateName = /upper\s*state|lower\s*state|region|area|sectional|qualifier|rookie|scywa|scusa|usa\s*wrestling|ncway|body\s*armor|middle\s*school|\bms\b|\bjv\b|girls|women|youth|\d+u\b/i.test(eventName);
					const isGirlsOrYouthDivision = ["Girls", "JV", "Middle School"].includes(eventDivision)
						|| /girls|women|jv|ms|middle|\d+u/i.test(String(eventItem.division || ""));
					const isStateChampionship = isPostseasonWindow && isStateName && !isExcludedStateName && !isGirlsOrYouthDivision;

					const isInCurrentSeason = eventDate >= seasonStartWindow && eventDate <= seasonEndWindow;
					const isDual = String(eventItem.eventSystem || "").trim().toLowerCase() === "wrestlingportal";
					const isCurrentSeasonVarsityTournament = isInCurrentSeason && isVarsityEvent && !isDual;

					// --- Placement Extraction (State Championships & Current-Season Varsity Tournaments) ---
					if (isStateChampionship || isCurrentSeasonVarsityTournament) {
						const orderedMatches = [...eventMatches].sort((firstMatch, secondMatch) => (firstMatch.sort || 0) - (secondMatch.sort || 0));
						let eventPlacement = null;

						for (let reverseIndex = orderedMatches.length - 1; reverseIndex >= 0; reverseIndex--) {
							const currentMatch = orderedMatches[reverseIndex];
							const roundNormalized = String(currentMatch.round || "").toLowerCase().trim();
							if (!roundNormalized) continue;

							if (roundNormalized === "finals" || roundNormalized === "final" || roundNormalized === "championship" || roundNormalized.includes("1st place") || roundNormalized.includes("1st-place")) {
								eventPlacement = currentMatch.isWinner ? 1 : 2;
								break;
							}
							if (roundNormalized.includes("true 2nd") || roundNormalized.includes("2nd place") || roundNormalized.includes("2nd-place")) {
								eventPlacement = currentMatch.isWinner ? 2 : 3;
								break;
							}
							if (roundNormalized.includes("3rd place") || roundNormalized.includes("3rd-place") || roundNormalized.includes("consi-final") || roundNormalized.includes("consolation final")) {
								eventPlacement = currentMatch.isWinner ? 3 : 4;
								break;
							}
							if (roundNormalized.includes("5th place") || roundNormalized.includes("5th-place")) {
								eventPlacement = currentMatch.isWinner ? 5 : 6;
								break;
							}
							if (roundNormalized.includes("7th place") || roundNormalized.includes("7th-place")) {
								eventPlacement = currentMatch.isWinner ? 7 : 8;
								break;
							}
						}

						const eventWeightClass = extractStandardWeightClass(eventMatches[0]?.weightClass || eventItem.weightClass) || "";

						if (isStateChampionship) {
							stateQualifierYearsSet.add(eventYear);
							if (eventPlacement && !statePlacementsByYear[eventYear]) {
								statePlacementsByYear[eventYear] = {
									year: eventYear,
									place: eventPlacement,
									placeLabel: ORDINALS[eventPlacement] || `${eventPlacement}th`,
									weightClass: eventWeightClass,
									eventName
								};
							}
						}

						if (isCurrentSeasonVarsityTournament && eventPlacement) {
							tournamentPlacements.push({
								date: eventItem.date,
								eventName,
								place: eventPlacement,
								placeLabel: ORDINALS[eventPlacement] || `${eventPlacement}th`,
								weightClass: eventWeightClass
							});
						}
					}

					// --- Career & Season Varsity Record (In-Season Nov - Mar 1) ---
					const isCareerInSeasonWindow = eventMonth >= 10 || eventMonth < 2 || (eventMonth === 2 && eventDay <= 1);
					if ((isVarsityEvent || isStateChampionship) && isCareerInSeasonWindow) {
						eventMatches.forEach((matchItem) => {
							const normalizedOpponentTeam = isInCurrentSeason
								? String(matchItem.vsTeam || "").trim().toLowerCase()
								: "";
							const isInStateOpponent = Boolean(
								normalizedOpponentTeam && inStateSchoolNames.has(normalizedOpponentTeam)
							);

							if (matchItem.isWinner) {
								careerWins += 1;
								if (isInCurrentSeason) {
									seasonWins += 1;
									if (isInStateOpponent) {
										inStateWins += 1;
									}
								}
							} else if (!/for/i.test(matchItem.winType || "")) {
								careerLosses += 1;
								if (isInCurrentSeason) {
									seasonLosses += 1;
									if (isInStateOpponent) {
										inStateLosses += 1;
									}
								}
							}
						});
					}

					// --- Current-Season Varsity Points by Weight Class (Matches teamweightclass.jsx) ---
					if (isInCurrentSeason && isVarsityEvent) {
						eventMatches.forEach((matchItem) => {
							const parsedWeightClass = extractStandardWeightClass(matchItem.weightClass || eventItem.weightClass);
							if (!parsedWeightClass) return;

							if (!seasonWeightStats[parsedWeightClass]) {
								seasonWeightStats[parsedWeightClass] = { wins: 0, losses: 0, points: 0 };
							}

							const winTypeNormalized = (matchItem.winType || "").toUpperCase();
							let matchPoints = 3;
							if (winTypeNormalized === "DEC") matchPoints = 3;
							else if (winTypeNormalized === "MD") matchPoints = 4;
							else if (winTypeNormalized === "TF") matchPoints = 5;
							else if (["F", "FF", "FOR", "DQ", "DEF"].includes(winTypeNormalized)) matchPoints = 6;

							if (matchItem.isWinner) {
								seasonWeightStats[parsedWeightClass].wins += 1;
								seasonWeightStats[parsedWeightClass].points += matchPoints;
							} else {
								seasonWeightStats[parsedWeightClass].losses += 1;
							}
						});
					}
				});

				const stateQualifierYears = Array.from(stateQualifierYearsSet).sort((firstYear, secondYear) => secondYear - firstYear);
				const statePlacements = Object.values(statePlacementsByYear).sort((firstPlacement, secondPlacement) => secondPlacement.year - firstPlacement.year);
				tournamentPlacements.sort((firstPlacement, secondPlacement) => new Date(secondPlacement.date) - new Date(firstPlacement.date));

				const parsedLastWeightClass = extractStandardWeightClass(wrestlerItem.schoolWeightClass || wrestlerItem.lastWeightClass);

				return {
					id: wrestlerId,
					sqlId: wrestlerItem.sqlId || null,
					name: wrestlerName,
					grade: formattedGrade,
					rating: wrestlerItem.rating ? Math.round(wrestlerItem.rating) : null,
					lastWeightClass: parsedLastWeightClass || (wrestlerItem.schoolWeightClass || wrestlerItem.lastWeightClass || ""),
					lastEventDate: wrestlerItem.lastEvent ? wrestlerItem.lastEvent.date : null,
					wrestledCurrentSeason: Boolean(wrestlerItem.lastEvent && wrestlerItem.lastEvent.date && new Date(wrestlerItem.lastEvent.date) >= seasonStartWindow),
					careerWins,
					careerLosses,
					seasonWins,
					seasonLosses,
					inStateWins,
					inStateLosses,
					statePlacements,
					stateQualifierCount: stateQualifierYears.length,
					stateQualifierYears,
					tournamentPlacements,
					matchUps: [],
					seasonWeightStats
				};
			});

			// --- Duplicate-Free Auto-Fill Across 14 Weight Classes ---
			const candidatePairs = [];
			profiles.forEach((profileItem) => {
				WEIGHT_CLASSES.forEach((weightClass) => {
					const weightStats = profileItem.seasonWeightStats[weightClass];
					if (weightStats && (weightStats.wins + weightStats.losses) > 0) {
						candidatePairs.push({
							weightClass,
							wrestlerId: profileItem.id,
							points: weightStats.points,
							wins: weightStats.wins,
							rating: profileItem.rating || 0,
							name: profileItem.name
						});
					}
				});
			});

			candidatePairs.sort((firstPair, secondPair) => {
				if (secondPair.points !== firstPair.points) return secondPair.points - firstPair.points;
				if (secondPair.wins !== firstPair.wins) return secondPair.wins - firstPair.wins;
				if (secondPair.rating !== firstPair.rating) return secondPair.rating - firstPair.rating;
				return firstPair.name.localeCompare(secondPair.name);
			});

			const assignedWrestlerIds = new Set();
			candidatePairs.forEach((candidatePair) => {
				if (!output.data.autoFillLineup[candidatePair.weightClass] && !assignedWrestlerIds.has(candidatePair.wrestlerId)) {
					output.data.autoFillLineup[candidatePair.weightClass] = candidatePair.wrestlerId;
					assignedWrestlerIds.add(candidatePair.wrestlerId);
				}
			});

			profiles.sort((firstProfile, secondProfile) => firstProfile.name.localeCompare(secondProfile.name));
			output.data.wrestlers = profiles;
		}
		catch (error) {
			output.status = 562;
			output.error = error.message;
			return output;
		}

		output.status = 200;
		return output;
	},

	tournamentLineupMatchups: async (teamIds, serverPath) => {
		const normalizedTeamIds = Array.isArray(teamIds)
			? [...new Set(teamIds.map((id) => String(id).trim()).filter(Boolean))]
			: [];
		const output = { data: { matchUpsByWrestlerId: {} } };

		if (normalizedTeamIds.length === 0) {
			output.status = 200;
			return output;
		}

		const todayDate = new Date();
		const startYear = todayDate.getMonth() >= 8 ? todayDate.getFullYear() : todayDate.getFullYear() - 1;
		const endYear = startYear + 1;
		const seasonStartWindow = new Date(`${startYear}-11-01T00:00:00`);
		const seasonEndWindow = new Date(`${endYear}-03-01T23:59:59`);
		const rosterCutoffWindow = new Date(`${startYear - 1}-11-01T00:00:00`);
		const startDateStr = `${startYear}-11-01`;
		const endDateStr = `${endYear}-03-01`;

		try {
			const [schoolResponse, wrestlerResponse] = await Promise.all([
				client.get(`${ serverPath }/data/school`),
				client.get(`${ serverPath }/data/wrestler?teamname=${ encodeURIComponent("Fort Mill") }&state=SC`)
			]);

			const selectedTeamIdSet = new Set(normalizedTeamIds);
			const selectedSchools = (schoolResponse.body.schools || []).filter((school) =>
				selectedTeamIdSet.has(String(school.id)) && !/^fort mill$/i.test((school.name || "").trim())
			);

			if (selectedSchools.length === 0) {
				output.status = 200;
				return output;
			}

			const schoolByLookupName = {};
			selectedSchools.forEach((school) => {
				const schoolInfo = { id: String(school.id), name: school.name };
				const candidateNames = [school.name, ...(school.lookupNames || [])];
				candidateNames.forEach((rawName) => {
					const normalizedName = String(rawName || "").trim().toLowerCase();
					if (normalizedName && !schoolByLookupName[normalizedName]) {
						schoolByLookupName[normalizedName] = schoolInfo;
					}
				});
			});

			const fetchedWrestlers = wrestlerResponse.body.wrestlers || [];
			const eligibleWrestlers = fetchedWrestlers.filter((wrestlerItem) =>
				wrestlerItem.lastEvent && wrestlerItem.lastEvent.date && new Date(wrestlerItem.lastEvent.date) >= rosterCutoffWindow
			);

			if (eligibleWrestlers.length === 0) {
				output.status = 200;
				return output;
			}

			const wrestlerIdentifiers = eligibleWrestlers.map((wrestlerItem) => wrestlerItem.id);
			const lookupKeys = Object.keys(schoolByLookupName);

			const [wrestlerEventsResponse, opponentWrestlersResponse] = await Promise.all([
				client.post(`${ serverPath }/data/wrestlereventget`).send({
					wrestlerIds: wrestlerIdentifiers,
					startDate: startDateStr,
					endDate: endDateStr
				}),
				lookupKeys.length > 0
					? client.post(`${ serverPath }/data/wrestlerget`)
						.send({
							state: "SC",
							teams: lookupKeys,
							select: ["sqlId", "name", "searchTeams", "schoolName", "lastTeam"]
						})
						.catch(() => ({ body: { wrestlers: [] } }))
					: Promise.resolve({ body: { wrestlers: [] } })
			]);

			const schoolByOpponentSqlId = {};
			(opponentWrestlersResponse.body.wrestlers || []).forEach((opponentItem) => {
				const opponentSqlId = opponentItem.sqlId !== null && opponentItem.sqlId !== undefined && opponentItem.sqlId !== ""
					? Number(opponentItem.sqlId)
					: null;
				if (!Number.isFinite(opponentSqlId) || opponentSqlId <= 0) return;

				const candidateTeams = [
					opponentItem.schoolName,
					opponentItem.lastTeam,
					...(Array.isArray(opponentItem.searchTeams) ? opponentItem.searchTeams : [])
				];
				for (const candidateTeam of candidateTeams) {
					const normalizedTeam = String(candidateTeam || "").trim().toLowerCase();
					if (normalizedTeam && schoolByLookupName[normalizedTeam]) {
						schoolByOpponentSqlId[opponentSqlId] = schoolByLookupName[normalizedTeam];
						break;
					}
				}
			});

			const isForfeitWinType = (winType) => /^(FOR|FORFEIT|FF|MFOR|MF|M\.?\s*FOR)$/i.test(String(winType || "").trim());
			const isForfeitOrDefaultWinType = (winType) => /^(FOR|FORFEIT|FF|MFOR|MF|M\.?\s*FOR|DEF|DEFAULT|INJ|INJURY)$/i.test(String(winType || "").trim());

			const eventsByWrestlerId = {};
			(wrestlerEventsResponse.body.wrestlerEvents || []).forEach((eventItem) => {
				const targetWrestlerId = String(eventItem.wrestlerId || "");
				if (!eventsByWrestlerId[targetWrestlerId]) {
					eventsByWrestlerId[targetWrestlerId] = [];
				}
				eventsByWrestlerId[targetWrestlerId].push(eventItem);
			});

			eligibleWrestlers.forEach((wrestlerItem) => {
				const wrestlerId = String(wrestlerItem.id);
				const lostOpponentSqlIds = new Set();
				const lostOpponentNames = new Set();
				const winsByOpponentKey = {};

				(eventsByWrestlerId[wrestlerId] || []).forEach((eventItem) => {
					if (!eventItem || !eventItem.date) return;

					let eventDate = null;
					const isoDateMatch = eventItem.date.toString().trim().match(/^(\d{4})-(\d{2})-(\d{2})/);
					if (isoDateMatch) {
						eventDate = new Date(parseInt(isoDateMatch[1], 10), parseInt(isoDateMatch[2], 10) - 1, parseInt(isoDateMatch[3], 10), 12, 0, 0);
					} else {
						eventDate = new Date(eventItem.date);
					}
					if (!eventDate || isNaN(eventDate.getTime())) return;
					if (eventDate < seasonStartWindow || eventDate > seasonEndWindow) return;

					const eventMatches = Array.isArray(eventItem.matches) ? eventItem.matches : [];
					if (eventMatches.length === 0) return;

					const firstMatchWithDivisionConvert = eventMatches.find((matchItem) => matchItem && matchItem.divisionConvert);
					const eventDivision = firstMatchWithDivisionConvert ? String(firstMatchWithDivisionConvert.divisionConvert).trim() : "";
					const isVarsityEvent = eventDivision === "Varsity";

					const eventName = String(eventItem.name || "").trim();
					const eventMonth = eventDate.getMonth();
					const eventDay = eventDate.getDate();
					const isPostseasonWindow = eventMonth === 1 || (eventMonth === 2 && eventDay <= 15);
					const isStateName = /schsl.*state|state\s+(championship|tournament)/i.test(eventName);
					const isExcludedStateName = /upper\s*state|lower\s*state|region|area|sectional|qualifier|rookie|scywa|scusa|usa\s*wrestling|ncway|body\s*armor|middle\s*school|\bms\b|\bjv\b|girls|women|youth|\d+u\b/i.test(eventName);
					const isGirlsOrYouthDivision = ["Girls", "JV", "Middle School"].includes(eventDivision)
						|| /girls|women|jv|ms|middle|\d+u/i.test(String(eventItem.division || ""));
					const isStateChampionship = isPostseasonWindow && isStateName && !isExcludedStateName && !isGirlsOrYouthDivision;

					if (!isVarsityEvent && !isStateChampionship) return;

					eventMatches.forEach((matchItem) => {
						const oppName = String(matchItem.vs || "").trim();
						const oppNameNorm = oppName.toLowerCase();
						const oppSqlId = matchItem.vsSqlId !== null && matchItem.vsSqlId !== undefined && matchItem.vsSqlId !== ""
							? Number(matchItem.vsSqlId)
							: null;
						const hasValidSqlId = Number.isFinite(oppSqlId) && oppSqlId > 0;

						if (!matchItem.isWinner) {
							if (!isForfeitOrDefaultWinType(matchItem.winType)) {
								if (hasValidSqlId) {
									lostOpponentSqlIds.add(oppSqlId);
								}
								if (oppNameNorm) {
									lostOpponentNames.add(oppNameNorm);
								}
							}
							return;
						}

						if (isForfeitWinType(matchItem.winType)) return;

						const normalizedVsTeam = String(matchItem.vsTeam || "").trim().toLowerCase();
						let matchedSchool = normalizedVsTeam ? schoolByLookupName[normalizedVsTeam] : null;
						if (!matchedSchool && hasValidSqlId) {
							matchedSchool = schoolByOpponentSqlId[oppSqlId] || null;
						}
						if (!matchedSchool) return;

						const opponentKey = hasValidSqlId
							? `sql:${oppSqlId}`
							: `name:${oppNameNorm || "unknown"}|school:${matchedSchool.id}`;

						if (!winsByOpponentKey[opponentKey]) {
							winsByOpponentKey[opponentKey] = {
								opponentName: oppName || "Unknown",
								opponentTeam: matchedSchool.name,
								opponentSqlId: hasValidSqlId ? oppSqlId : null,
								schoolId: matchedSchool.id,
								winCount: 0
							};
						}
						winsByOpponentKey[opponentKey].winCount += 1;
					});
				});

				const matchUps = Object.values(winsByOpponentKey)
					.filter((entry) => {
						if (entry.opponentSqlId && lostOpponentSqlIds.has(entry.opponentSqlId)) {
							return false;
						}
						const entryNameNorm = String(entry.opponentName || "").trim().toLowerCase();
						if (entryNameNorm && lostOpponentNames.has(entryNameNorm)) {
							return false;
						}
						return true;
					})
					.sort((firstEntry, secondEntry) => {
						if (secondEntry.winCount !== firstEntry.winCount) {
							return secondEntry.winCount - firstEntry.winCount;
						}
						const teamCompare = String(firstEntry.opponentTeam || "").localeCompare(String(secondEntry.opponentTeam || ""));
						if (teamCompare !== 0) return teamCompare;
						return String(firstEntry.opponentName || "").localeCompare(String(secondEntry.opponentName || ""));
					});

				output.data.matchUpsByWrestlerId[wrestlerId] = matchUps;
			});

			output.status = 200;
			return output;
		}
		catch (error) {
			output.status = 562;
			output.error = error.message;
			return output;
		}
	},

	teamLeaderboardLoad: async (seasonName, serverPath) => {
		const output = { data: { wrestlers: [], seasonName: "", hasPreviousSeasonData: false } };

		let startYear;
		if (seasonName && /^\d{2}-\d{2}$/.test(seasonName)) {
			const startYearShort = parseInt(seasonName.split("-")[0], 10);
			startYear = 2000 + startYearShort;
		} else {
			const todayDate = new Date();
			const currentCalendarYear = todayDate.getFullYear();
			startYear = todayDate.getMonth() >= 8 ? currentCalendarYear : currentCalendarYear - 1;
		}
		const endYear = startYear + 1;
		
		const startDate = `${startYear}-11-01`;
		const endDate = `${endYear}-03-01`;
		const prevSeasonStart = `${startYear - 1}-11-01`;
		const prevSeasonEnd = `${startYear}-03-01`;
		
		const shortStart = startYear.toString().slice(-2);
		const shortEnd = endYear.toString().slice(-2);
		output.data.seasonName = `${shortStart}-${shortEnd}`;

		try {
			const wrestlerResponse = await client.get(`${ serverPath }/data/wrestler?teamname=${ encodeURIComponent("Fort Mill") }&state=SC`);
			const fetchedWrestlers = wrestlerResponse.body.wrestlers || [];

			const seasonStartWindow = new Date(`${startDate}T00:00:00`);
			const seasonEndWindow = new Date(`${endDate}T23:59:59`);

			const eligibleWrestlers = fetchedWrestlers.filter(wrestlerItem => 
				wrestlerItem.lastEvent && wrestlerItem.lastEvent.date && new Date(wrestlerItem.lastEvent.date) >= seasonStartWindow
				);

			const wrestlerIdentifiers = eligibleWrestlers.map(wrestlerItem => wrestlerItem.id);
			if (wrestlerIdentifiers.length === 0) {
				output.status = 200;
				return output;
			}

			const wrestlerEventsResponse = await client.get(`${ serverPath }/data/wrestlerevent?wrestlerids=${ encodeURIComponent(JSON.stringify(wrestlerIdentifiers)) }`);
			const rawWrestlerEvents = (wrestlerEventsResponse.body.wrestlerEvents || []).filter(isFortMillEvent);

			const eventsByWrestlerId = {};
			rawWrestlerEvents.forEach(event => {
				const targetWrestlerId = event.wrestlerId;
				if (!eventsByWrestlerId[targetWrestlerId]) {
					eventsByWrestlerId[targetWrestlerId] = [];
				}
				eventsByWrestlerId[targetWrestlerId].push(event);
			});

			output.data.wrestlers = eligibleWrestlers.map(wrestlerItem => ({
				id: wrestlerItem.id,
				sqlId: wrestlerItem.sqlId,
				name: wrestlerItem.name,
				rating: wrestlerItem.rating,
				deviation: wrestlerItem.deviation,
				states: wrestlerItem.states,
				searchTeams: wrestlerItem.searchTeams,
				lastEvent: wrestlerItem.lastEvent,
				lastWeightClass: wrestlerItem.lastWeightClass,
				events: eventsByWrestlerId[wrestlerItem.id] || []
			}));

			output.data.hasPreviousSeasonData = rawWrestlerEvents.some(event => {
				const eventDate = new Date(event.date);
				return eventDate >= new Date(`${prevSeasonStart}T00:00:00`) && eventDate <= new Date(`${prevSeasonEnd}T23:59:59`);
			});
		}
		catch (error) {
			output.status = 562;
			output.error = error.message;
			return output;
		}
		
		output.status = 200;
		return output;
	},

	teamLeaderboardPdf: async (seasonName, options = {}, serverPath) => {
		const loadResult = await api.teamLeaderboardLoad(seasonName, serverPath);
		if (loadResult.error) {
			return { status: loadResult.status || 562, error: loadResult.error };
		}

		const divisionConfigs = parseDivisionConfigs(options);
		if (divisionConfigs.length === 0) {
			return { status: 400, error: "Please select at least one division to generate the PDF." };
		}

		const activeSeason = loadResult.data.seasonName;
		const divisionDatasets = buildDivisionPrintDatasets(
			loadResult.data.wrestlers || [],
			activeSeason,
			divisionConfigs
		);

		if (divisionDatasets.length === 0) {
			return { status: 404, error: "No leaderboard stats found for the selected season and division(s)." };
		}

		const generatedDateText = formatTodaySlashDate(new Date());
		const pdfResult = await generateLeaderboardPdfBuffer({
			seasonName: activeSeason,
			generatedDateText,
			divisionDatasets
		});

		return {
			status: 200,
			buffer: pdfResult.buffer,
			filename: pdfResult.filename,
			pageCount: pdfResult.pageCount,
			seasonName: activeSeason,
			generatedDateText,
			divisionDatasets
		};
	},

	weeklyLeaderboardEmailPreview: async (seasonName, customNote, serverPath) => {
		const pdfResult = await api.teamLeaderboardPdf(seasonName, { includeAll: true }, serverPath);
		if (pdfResult.error) {
			return { status: pdfResult.status || 500, error: pdfResult.error };
		}

		const html = buildLeaderboardEmailHtml({
			seasonName: pdfResult.seasonName,
			generatedDateText: pdfResult.generatedDateText,
			divisionDatasets: pdfResult.divisionDatasets,
			pageCount: pdfResult.pageCount,
			filename: pdfResult.filename,
			customNote
		});

		const divisionSummary = pdfResult.divisionDatasets.map((division) => ({
			key: division.key,
			label: division.label,
			wrestlerCount: division.records.length,
			pages: division.includeTable ? (division.records.length > 40 ? 1 + Math.ceil(division.records.length / 35) : 2) : 1
		}));

		return {
			status: 200,
			data: {
				subject: `FM Wrestling Wall Leaderboard - ${pdfResult.generatedDateText}`,
				html,
				filename: pdfResult.filename,
				pageCount: pdfResult.pageCount,
				seasonName: pdfResult.seasonName,
				divisionSummary
			}
		};
	},

	parentEmailLoad: async (serverPath, statusFilter) => {
		const output = { data: { parentEmails: [] } };

		try {
			try {
				const existingCheckResponse = await client.get(`${serverPath}/data/parentemail`);
				if (!existingCheckResponse.body || !existingCheckResponse.body.parentEmails || existingCheckResponse.body.parentEmails.length === 0) {
					const csvFilePath = path.resolve(process.cwd(), "working", "Team Email.csv");
					if (fs.existsSync(csvFilePath)) {
						const csvTextContent = fs.readFileSync(csvFilePath, "utf8");

						const resultRows = [];
						let currentRowFields = [];
						let currentField = "";
						let isInsideQuotes = false;

						for (let characterIndex = 0; characterIndex < csvTextContent.length; characterIndex++) {
							const currentCharacter = csvTextContent[characterIndex];
							const nextCharacter = csvTextContent[characterIndex + 1];

							if (currentCharacter === '"') {
								if (isInsideQuotes && nextCharacter === '"') {
									currentField += '"';
									characterIndex++;
								} else {
									isInsideQuotes = !isInsideQuotes;
								}
							} else if (currentCharacter === ',' && !isInsideQuotes) {
								currentRowFields.push(currentField.trim());
								currentField = "";
							} else if ((currentCharacter === '\r' || currentCharacter === '\n') && !isInsideQuotes) {
								if (currentCharacter === '\r' && nextCharacter === '\n') {
									characterIndex++;
								}
								currentRowFields.push(currentField.trim());
								if (currentRowFields.some(fieldValue => fieldValue.length > 0)) {
									resultRows.push(currentRowFields);
								}
								currentRowFields = [];
								currentField = "";
							} else {
								currentField += currentCharacter;
							}
						}

						if (currentField.length > 0 || currentRowFields.length > 0) {
							currentRowFields.push(currentField.trim());
							if (currentRowFields.some(fieldValue => fieldValue.length > 0)) {
								resultRows.push(currentRowFields);
							}
						}

						if (resultRows.length > 1) {
							const headerRow = resultRows[0].map(headerName => headerName.trim().toLowerCase());
							const getColumnIndex = (columnName) => headerRow.findIndex(headerName => headerName.includes(columnName.toLowerCase()));

							const emailIndex = getColumnIndex("emails");
							const nameIndex = getColumnIndex("name");
							const wrestlersIndex = getColumnIndex("wrestlers");
							const coachIndex = getColumnIndex("coach");
							const varsityIndex = getColumnIndex("varsity");
							const jvIndex = getColumnIndex("jv");
							const middleIndex = getColumnIndex("middle");
							const gradeIndex = getColumnIndex("grade");

							const recordsToInsert = [];

							for (let rowIndex = 1; rowIndex < resultRows.length; rowIndex++) {
								const currentRow = resultRows[rowIndex];
								if (!currentRow || currentRow.length === 0) continue;

								const rawEmail = emailIndex !== -1 && currentRow[emailIndex] ? currentRow[emailIndex].trim() : "";
								const rawName = nameIndex !== -1 && currentRow[nameIndex] ? currentRow[nameIndex].trim() : "";

								if (!rawEmail && !rawName) continue;

								const isCoach = coachIndex !== -1 && (currentRow[coachIndex] || "").trim().toUpperCase() === "Y";

								const rawWrestlers = wrestlersIndex !== -1 ? (currentRow[wrestlersIndex] || "").trim() : "";
								const rawGrades = gradeIndex !== -1 ? (currentRow[gradeIndex] || "").trim() : "";

								const wrestlerNames = rawWrestlers ? rawWrestlers.split(/;|,/).map(wrestlerName => wrestlerName.trim()).filter(Boolean) : [];
								const gradeValues = rawGrades ? rawGrades.split(/;|,/).map(grade => grade.trim()).filter(Boolean) : [];

								const isVarsity = varsityIndex !== -1 && (currentRow[varsityIndex] || "").trim().toUpperCase() === "Y";
								const isJv = jvIndex !== -1 && (currentRow[jvIndex] || "").trim().toUpperCase() === "Y";
								const isMiddle = middleIndex !== -1 && (currentRow[middleIndex] || "").trim().toUpperCase() === "Y";

								const wrestlers = wrestlerNames.map((wrestlerName, wrestlerIndex) => {
									const assignedGrade = gradeValues[wrestlerIndex] || gradeValues[0] || "";
									return {
										name: wrestlerName,
										grade: assignedGrade,
										isVarsity: isVarsity,
										isJV: isJv,
										isMiddle: isMiddle
									};
								});

								recordsToInsert.push({
									email: rawEmail,
									name: rawName,
									isCoach: isCoach,
									status: "active",
									wrestlers: wrestlers
								});
							}

							if (recordsToInsert.length > 0) {
								await client.post(`${serverPath}/data/parentemail/bulk`).send({ records: recordsToInsert });
							}
						}
					}
				}
			}
			catch (seedError) {
				console.warn("Error seeding parent emails:", seedError.message);
			}

			let requestUrl = `${serverPath}/data/parentemail`;
			if (statusFilter && statusFilter !== "all") {
				requestUrl += `?status=${encodeURIComponent(statusFilter)}`;
			}

			const clientResponse = await client.get(requestUrl);
			output.data.parentEmails = clientResponse.body.parentEmails || [];
			output.status = 200;
		}
		catch (error) {
			output.status = 500;
			output.error = error.message;
		}

		return output;
	},

	parentEmailSave: async (saveRecord, serverPath) => {
		const output = {};

		try {
			const clientResponse = await client.post(`${serverPath}/data/parentemail`).send({ parentEmail: saveRecord });
			output.status = 200;
			output.data = clientResponse.body;
		}
		catch (error) {
			output.status = 500;
			output.error = error.message;
		}

		return output;
	},

	parentEmailBulkUpload: async (records, serverPath) => {
		const output = {};

		try {
			const clientResponse = await client.post(`${serverPath}/data/parentemail/bulk`).send({ records: records });
			output.status = 200;
			output.data = clientResponse.body;
		}
		catch (error) {
			output.status = 500;
			output.error = error.message;
		}

		return output;
	},

	parentEmailBulkStatus: async (recordIds, targetStatus, serverPath) => {
		const output = {};

		try {
			const clientResponse = await client.post(`${serverPath}/data/parentemail/status`).send({ ids: recordIds, status: targetStatus });
			output.status = 200;
			output.data = clientResponse.body;
		}
		catch (error) {
			output.status = 500;
			output.error = error.message;
		}

		return output;
	},

	parentEmailDelete: async (recordId, serverPath) => {
		const output = {};

		try {
			const clientResponse = await client.delete(`${serverPath}/data/parentemail?id=${recordId}`);
			output.status = 200;
			output.data = clientResponse.body;
		}
		catch (error) {
			output.status = 500;
			output.error = error.message;
		}

		return output;
	},

	authGoogle: async (request, response) => {
		const googleAuthorizationUrl = "https://accounts.google.com/o/oauth2/v2/auth";
		const scopes = [
			"https://www.googleapis.com/auth/userinfo.profile",
			"https://www.googleapis.com/auth/userinfo.email",
			"https://www.googleapis.com/auth/gmail.modify"
		];

		const rawHost = request.get("x-forwarded-host") || request.get("host") || "";
		const host = rawHost.split(":")[0];
		let protocol = request.get("x-forwarded-proto") || request.protocol || "https";
		if (host.includes("beynum.com")) {
			protocol = "https";
		}
		const constructedUri = `${protocol}://${rawHost}/api/aiemailgoogleauthcallback`;

		let redirectUri = constructedUri;
		if (config.google && config.google.redirect_uris && config.google.redirect_uris.length > 0) {
			const matched = config.google.redirect_uris.find(uri => uri === constructedUri);
			if (matched) {
				redirectUri = matched;
			} else {
				const matchedHost = config.google.redirect_uris.find(uri => uri.includes(host));
				redirectUri = matchedHost || config.google.redirect_uris[0];
			}
		}

		const query = {
			client_id: config.google.client_id,
			redirect_uri: redirectUri,
			response_type: "code",
			scope: scopes.join(" "),
			access_type: "offline",
			prompt: "consent",
			state: request.query.state || "vtp"
		};

		const queryString = new URLSearchParams(query).toString();
		const authorizationUrl = `${googleAuthorizationUrl}?${queryString}`;
		response.redirect(authorizationUrl);
	},

	authGoogleCallback: async (request, response) => {
		if (request.query.error) {
			return response.send(`
				<html>
					<body>
						<script>
							if (window.opener) {
								window.opener.postMessage({ error: "${request.query.error}" }, '*');
							}
							window.close();
						</script>
						<p>Authentication error: ${request.query.error}</p>
					</body>
				</html>
			`);
		}

		try {
			const authorizationCode = request.query.code;
			const rawHost = request.get("x-forwarded-host") || request.get("host") || "";
			const host = rawHost.split(":")[0];
			let protocol = request.get("x-forwarded-proto") || request.protocol || "https";
			if (host.includes("beynum.com")) {
				protocol = "https";
			}
			const constructedUri = `${protocol}://${rawHost}/api/aiemailgoogleauthcallback`;

			let redirectUri = constructedUri;
			if (config.google && config.google.redirect_uris && config.google.redirect_uris.length > 0) {
				const matched = config.google.redirect_uris.find(uri => uri === constructedUri);
				if (matched) {
					redirectUri = matched;
				} else {
					const matchedHost = config.google.redirect_uris.find(uri => uri.includes(host));
					redirectUri = matchedHost || config.google.redirect_uris[0];
				}
			}

			const tokenResponse = await client
				.post(config.google.token_uri)
				.send({
					code: authorizationCode,
					client_id: config.google.client_id,
					client_secret: config.google.client_secret,
					redirect_uri: redirectUri,
					grant_type: "authorization_code",
				});

			const accessToken = tokenResponse.body.access_token;
			const refreshToken = tokenResponse.body.refresh_token;
			const expiresIn = tokenResponse.body.expires_in;
			const expirationDate = new Date(new Date().getTime() + expiresIn * 1000);

			const userProfileResponse = await client
				.get("https://www.googleapis.com/oauth2/v2/userinfo")
				.set("Authorization", `Bearer ${accessToken}`);

			const algorithm = 'aes-256-cbc';
			const keyString = config.sessionSecret || config.jwt || "fortmill_wrestling_session_secret_key_123456789";
			const key = crypto.createHash('sha256').update(keyString).digest();
			const iv = crypto.randomBytes(16);
			const cipher = crypto.createCipheriv(algorithm, key, iv);
			let encrypted = cipher.update(refreshToken || "");
			encrypted = Buffer.concat([encrypted, cipher.final()]);
			const encryptedRefreshToken = iv.toString('hex') + ':' + encrypted.toString('hex');

			const saveConfigRecord = {
				key: "googleAuth",
				value: {
					googleEmail: userProfileResponse.body?.email || "",
					googleName: userProfileResponse.body?.name || "",
					refreshToken: encryptedRefreshToken,
					refreshExpireDate: expirationDate,
					connectedAt: new Date()
				}
			};

			const serverPath = `${request.protocol}://${request.get("host")}`;
			await client.post(`${serverPath}/data/serverconfig`).send({ serverConfig: saveConfigRecord });

			const outputPayload = {
				success: true,
				googleEmail: userProfileResponse.body?.email,
				googleName: userProfileResponse.body?.name
			};

			response.send(`
				<html>
					<body>
						<script>
							if (window.opener) {
								window.opener.postMessage(${JSON.stringify(outputPayload)}, '*');
							}
							window.close();
						</script>
						<p>Authenticated successfully. You can close this window.</p>
					</body>
				</html>
			`);
		} catch (error) {
			response.send(`
				<html>
					<body>
						<script>
							if (window.opener) {
								window.opener.postMessage({ error: "${error.message}" }, '*');
							}
							window.close();
						</script>
						<p>An error occurred: ${error.message}</p>
					</body>
				</html>
			`);
		}
	},

	aiEmailGetStatus: async (serverPath) => {
		try {
			const configResponse = await client.get(`${serverPath}/data/serverconfig?key=googleAuth`);
			const serverConfigs = configResponse.body && configResponse.body.serverConfigs;
			if (serverConfigs && serverConfigs.length > 0 && serverConfigs[0].value && serverConfigs[0].value.refreshToken) {
				const configVal = serverConfigs[0].value;
				return {
					connected: true,
					googleEmail: configVal.googleEmail || "",
					googleName: configVal.googleName || "",
					connectedAt: configVal.connectedAt
				};
			}
			return { connected: false };
		} catch (error) {
			return { connected: false, error: error.message };
		}
	},

	aiEmailLoadInbox: async (serverPath) => {
		try {
			const configResponse = await client.get(`${serverPath}/data/serverconfig?key=googleAuth`);
			const serverConfigs = configResponse.body && configResponse.body.serverConfigs;
			if (!serverConfigs || serverConfigs.length === 0 || !serverConfigs[0].value || !serverConfigs[0].value.refreshToken) {
				return { error: "Google account not connected", status: 401 };
			}

			const googleAuthVal = serverConfigs[0].value;
			const algorithm = 'aes-256-cbc';
			const keyString = config.sessionSecret || config.jwt || "fortmill_wrestling_session_secret_key_123456789";
			const key = crypto.createHash('sha256').update(keyString).digest();
			const textParts = googleAuthVal.refreshToken.split(':');
			const iv = Buffer.from(textParts.shift(), 'hex');
			const encryptedBuffer = Buffer.from(textParts.join(':'), 'hex');
			const decipher = crypto.createDecipheriv(algorithm, key, iv);
			let decrypted = decipher.update(encryptedBuffer);
			decrypted = Buffer.concat([decrypted, decipher.final()]);
			const decryptedRefreshToken = decrypted.toString();

			const oAuth2Client = new google.auth.OAuth2(
				config.google.client_id,
				config.google.client_secret,
				config.google.redirect_uris[0]
			);
			oAuth2Client.setCredentials({ refresh_token: decryptedRefreshToken });

			const Gmail = google.gmail({ version: 'v1', auth: oAuth2Client });
			const listResponse = await Gmail.users.messages.list({
				userId: 'me',
				q: 'label:INBOX'
			});

			if (!listResponse.data.messages || listResponse.data.messages.length === 0) {
				return { messages: [] };
			}

			const messages = [];
			for (const msgItem of listResponse.data.messages) {
				const emailResponse = await Gmail.users.messages.get({
					userId: 'me',
					id: msgItem.id,
					format: 'full'
				});

				const headers = emailResponse.data.payload?.headers || [];
				const subjectHeader = headers.find(header => header.name.toLowerCase() === 'subject');
				const fromHeader = headers.find(header => header.name.toLowerCase() === 'from');
				const dateHeader = headers.find(header => header.name.toLowerCase() === 'date');

				let body = extractEmailBody(emailResponse.data.payload);
				if (!body) {
					body = emailResponse.data.snippet || '';
				}

				messages.push({
					id: msgItem.id,
					threadId: msgItem.threadId,
					subject: subjectHeader ? subjectHeader.value : '(No Subject)',
					from: fromHeader ? fromHeader.value : 'Unknown Sender',
					date: dateHeader ? dateHeader.value : '',
					snippet: emailResponse.data.snippet || '',
					body: body,
					attachments: extractEmailAttachments(emailResponse.data.payload)
				});
			}

			return { messages: messages };
		} catch (error) {
			return { error: error.message, status: 500 };
		}
	},

	aiEmailGenerateResponse: async (emailSubject, emailBody, emailSender) => {
		const API_KEY = config.geminiAPIKey;
		if (!API_KEY) {
			return { error: "GEMINI_API_KEY not configured", status: 500 };
		}

		const url = `https://generativelanguage.googleapis.com/v1beta/models/${ config.geminiModel }:generateContent?key=${API_KEY}`;

		let cleanedEmailBody = emailBody || "";

		const replyHeaderPatterns = [
			/\n\s*On\s+.*?\s+wrote:\s*/i,
			/\n\s*-{3,}\s*Original Message\s*-{3,}/i,
			/\n\s*From:\s+.*?\nSent:\s+.*?\n/i,
			/\n\s*_{3,}/
		];

		for (const patternItem of replyHeaderPatterns) {
			const patternMatch = cleanedEmailBody.match(patternItem);
			if (patternMatch && patternMatch.index !== undefined) {
				cleanedEmailBody = cleanedEmailBody.substring(0, patternMatch.index);
			}
		}

		const bodyLines = cleanedEmailBody.split('\n');
		const nonQuotedBodyLines = [];
		for (const currentLine of bodyLines) {
			if (currentLine.trim().startsWith('>')) {
				break;
			}
			nonQuotedBodyLines.push(currentLine);
		}

		cleanedEmailBody = nonQuotedBodyLines.join('\n').trim() || (emailBody || "").trim();

		const prompt = `
You are a helpful team parent coordinator for the Fort Mill High School Wrestling Team, the Yellow Jackets. 
Your task is to review the following email received in our team inbox and draft a friendly, professional, clear, and informative response to be sent out to team parents or back to the sender.

Original Email Details:
From: ${emailSender || "Parent / Coach"}
Subject: ${emailSubject || "Team Update"}
Body:
---
${cleanedEmailBody || "(No body text)"}
---


Instructions for response:
- Tone: Friendly, supportive, athletic, clear, and encouraging.
- Format: Plain text with clean formatting ready for email body. Start with a warm greeting like "Hi Team Parents,".
- Clearly state the main points (e.g., practice time changes, game location, required gear). Use bullet points for lists if it makes it easier to read.
- Make it fun by adding emoji
- Ensure all key details like dates, times, and locations are present and easy to find.
- Do not include any place holders. The email should be ready to send without review.
- Keep the response clear, accurate, and directly aligned with the original message content.
- Conclude with support for Yellow Jackets and don't sign your name.
- AVOID call to action. Only provide information in an informative way.
- Don't repeat the subject in the body.
- IMPORTANT: Do not add any information that was not in the original email body or the attached document. Just reformat and rephrase what is there.
`;

		const requestBody = { "contents": [{ "parts": [{ "text": prompt }] }] };

		try {
			const response = await client.post(url)
				.send(requestBody)
				.set('Content-Type', 'application/json');

			if (response.status === 200 && response.body.candidates && response.body.candidates[0].content.parts[0].text) {
				const rawText = response.body.candidates[0].content.parts[0].text;
				const htmlText = markedParse(rawText);
				return { text: htmlText };
			} else {

				return { error: `Gemini API returned status ${response.status}`, status: 580 };
			}
		} catch (error) {
			return { error: error.message, status: 580 };
		}
	},

	aiEmailSendAndArchive: async (serverPath, messageId, recipientEmails, subject, bodyHtml, attachments = []) => {
		try {
			if (!messageId || !recipientEmails || recipientEmails.length === 0) {
				return { error: "Missing message ID or recipient emails", status: 400 };
			}

			const configResponse = await client.get(`${serverPath}/data/serverconfig?key=googleAuth`);
			const serverConfigs = configResponse.body && configResponse.body.serverConfigs;
			if (!serverConfigs || serverConfigs.length === 0 || !serverConfigs[0].value || !serverConfigs[0].value.refreshToken) {
				return { error: "Google account not connected", status: 401 };
			}

			const googleAuthVal = serverConfigs[0].value;
			const algorithm = 'aes-256-cbc';
			const keyString = config.sessionSecret || config.jwt || "fortmill_wrestling_session_secret_key_123456789";
			const key = crypto.createHash('sha256').update(keyString).digest();
			const textParts = googleAuthVal.refreshToken.split(':');
			const iv = Buffer.from(textParts.shift(), 'hex');
			const encryptedBuffer = Buffer.from(textParts.join(':'), 'hex');
			const decipher = crypto.createDecipheriv(algorithm, key, iv);
			let decrypted = decipher.update(encryptedBuffer);
			decrypted = Buffer.concat([decrypted, decipher.final()]);
			const decryptedRefreshToken = decrypted.toString();

			const oAuth2Client = new google.auth.OAuth2(
				config.google.client_id,
				config.google.client_secret,
				config.google.redirect_uris[0]
			);
			oAuth2Client.setCredentials({ refresh_token: decryptedRefreshToken });

			const Gmail = google.gmail({ version: 'v1', auth: oAuth2Client });
			const boundary = `----=_Part_${Math.random().toString().slice(2)}`;

			const attachmentLines = [];
			if (Array.isArray(attachments) && attachments.length > 0) {
				for (const att of attachments) {
					if (att && att.attachmentId) {
						try {
							const attRes = await Gmail.users.messages.attachments.get({
								userId: 'me',
								messageId: messageId,
								id: att.attachmentId
							});
							if (attRes.data && attRes.data.data) {
								const standardBase64 = Buffer.from(attRes.data.data, 'base64url').toString('base64');
								const safeFilename = (att.filename || 'attachment').replace(/["\r\n]/g, '');
								attachmentLines.push(`--${boundary}`);
								attachmentLines.push(`Content-Type: ${att.mimeType || 'application/octet-stream'}; name="${safeFilename}"`);
								attachmentLines.push(`Content-Disposition: attachment; filename="${safeFilename}"`);
								attachmentLines.push('Content-Transfer-Encoding: base64');
								attachmentLines.push('');
								attachmentLines.push(standardBase64);
								attachmentLines.push('');
							}
						} catch (attError) {
							console.warn(`Error fetching attachment ${att.filename} (${att.attachmentId}):`, attError.message);
						}
					}
				}
			}

			const emailLines = [
				`Subject: ${subject || "Fort Mill Wrestling Update"}`,
				`Bcc: ${recipientEmails.join(',')}`,
				'MIME-Version: 1.0',
				`Content-Type: multipart/mixed; boundary="${boundary}"`,
				'',
				`--${boundary}`,
				'Content-Type: text/html; charset="UTF-8"',
				'Content-Transfer-Encoding: 7bit',
				'',
				bodyHtml,
				''
			];

			if (attachmentLines.length > 0) {
				emailLines.push(...attachmentLines);
			}

			emailLines.push(`--${boundary}--`);

			const rawEmail = emailLines.join('\r\n');
			const base64EncodedEmail = Buffer.from(rawEmail).toString('base64url');

			await Gmail.users.messages.send({
				userId: 'me',
				requestBody: {
					raw: base64EncodedEmail
				}
			});

			await Gmail.users.messages.modify({
				userId: 'me',
				id: messageId,
				requestBody: {
					removeLabelIds: ['INBOX']
				}
			});

			return { success: true, message: "Email sent and archived successfully" };
		} catch (error) {
			return { error: error.message, status: 500 };
		}
	},

	aiEmailArchiveMessage: async (serverPath, messageId) => {
		try {
			if (!messageId) {
				return { error: "Missing message ID", status: 400 };
			}

			const configResponse = await client.get(`${serverPath}/data/serverconfig?key=googleAuth`);
			const serverConfigs = configResponse.body && configResponse.body.serverConfigs;
			if (!serverConfigs || serverConfigs.length === 0 || !serverConfigs[0].value || !serverConfigs[0].value.refreshToken) {
				return { error: "Google account not connected", status: 401 };
			}

			const googleAuthVal = serverConfigs[0].value;
			const algorithm = 'aes-256-cbc';
			const keyString = config.sessionSecret || config.jwt || "fortmill_wrestling_session_secret_key_123456789";
			const key = crypto.createHash('sha256').update(keyString).digest();
			const textParts = googleAuthVal.refreshToken.split(':');
			const iv = Buffer.from(textParts.shift(), 'hex');
			const encryptedBuffer = Buffer.from(textParts.join(':'), 'hex');
			const decipher = crypto.createDecipheriv(algorithm, key, iv);
			let decrypted = decipher.update(encryptedBuffer);
			decrypted = Buffer.concat([decrypted, decipher.final()]);
			const decryptedRefreshToken = decrypted.toString();

			const oAuth2Client = new google.auth.OAuth2(
				config.google.client_id,
				config.google.client_secret,
				config.google.redirect_uris[0]
			);
			oAuth2Client.setCredentials({ refresh_token: decryptedRefreshToken });

			const Gmail = google.gmail({ version: 'v1', auth: oAuth2Client });
			await Gmail.users.messages.modify({
				userId: 'me',
				id: messageId,
				requestBody: {
					removeLabelIds: ['INBOX']
				}
			});

			return { success: true, message: "Email archived successfully" };
		} catch (error) {
			return { error: error.message, status: 500 };
		}
	},


	wrestlerEventBulkSave: async (wrestlerEvents, serverPath) => {
		const output = {
			data: {
				wrestlerEvents: []
			}
		};

		if (!wrestlerEvents || !Array.isArray(wrestlerEvents) || wrestlerEvents.length === 0) {
			output.status = 400;
			output.error = "Missing or empty wrestlerEvents array for bulk save";
			return output;
		}

		for (let wrestlerIndex = 0; wrestlerIndex < wrestlerEvents.length; wrestlerIndex++) {
			try {
				const clientResponse = await client.post(`${ serverPath }/data/wrestlerevent`).send({ wrestlerEvent: wrestlerEvents[wrestlerIndex] }).then();
				output.data.wrestlerEvents.push({ index: wrestlerIndex, id: clientResponse.body.id });
			}
			catch (error) {
				output.status = 560;
				output.data.wrestlerEvents.push({ index: wrestlerIndex, error: error.message });
			}
		}

		output.status = output.status || 200;
		return output;
	},

	newwrestlerLoad: async (timespanDays = 3, serverPath) => {
		const outputResults = {};
		const parsedDays = parseInt(timespanDays, 10) || 3;
		const cutoffDate = new Date(Date.now() - (parsedDays * 24 * 60 * 60 * 1000));

		try {
			// Step 1: Call data layer wrestler (get) with createdSince parameter
			const wrestlerResponse = await client.get(`${ serverPath }/data/wrestler?createdsince=${ cutoffDate.toISOString() }`);
			const wrestlers = wrestlerResponse.body?.wrestlers || wrestlerResponse.body || [];

			// Step 2: Extract list of wrestler IDs
			const wrestlerIds = wrestlers
				.map(wrestlerRecord => wrestlerRecord._id || wrestlerRecord.id);

			// Step 3: Fetch duplicates for target wrestler IDs from data layer function wrestlerDuplicates
			let wrestlersWithDuplicatesList = [];
			if (wrestlerIds.length > 0) {
				const duplicatesSearchResponse = await client.post(`${ serverPath }/data/wrestlerduplicates`, {
					wrestlerids: wrestlerIds
				});
				wrestlersWithDuplicatesList = duplicatesSearchResponse.body?.wrestlers || [];
			}

			// Step 4: Fetch existing saved duplicates
			const duplicatesResponse = await client.get(`${ serverPath }/data/duplicate?status=pending`);
			const existingDuplicates = duplicatesResponse.body?.duplicates || [];

			// Index saved wrestler SQL IDs
			const savedWrestlerSqlIds = new Set();
			for (const duplicateRecord of existingDuplicates) {
				if (duplicateRecord.primary?.sqlId) {
					savedWrestlerSqlIds.add(duplicateRecord.primary.sqlId);
				}
				for (const duplicateItem of duplicateRecord.duplicates || []) {
					if (duplicateItem?.sqlId) {
						savedWrestlerSqlIds.add(duplicateItem.sqlId);
					}
				}
			}

			const newWrestlerSqlIds = new Set(
				wrestlers
					.map(wrestlerRecord => wrestlerRecord.sqlId)
					.filter(sqlIdValue => sqlIdValue !== undefined && sqlIdValue !== null)
			);

			const wrestlersWithMatches = wrestlersWithDuplicatesList
				.filter(wrestlerItem => (wrestlerItem.potentialDuplicates || []).length > 0);

			// Normalize candidate records and merge overlapping groups via Union-Find
			const wrestlerBySqlId = new Map();
			const parentMap = new Map();

			const ensureNode = (sqlIdValue) => {
				if (!parentMap.has(sqlIdValue)) {
					parentMap.set(sqlIdValue, sqlIdValue);
				}
			};

			const findRoot = (sqlIdValue) => {
				ensureNode(sqlIdValue);
				let root = sqlIdValue;
				while (parentMap.get(root) !== root) {
					root = parentMap.get(root);
				}
				let current = sqlIdValue;
				while (parentMap.get(current) !== root) {
					const next = parentMap.get(current);
					parentMap.set(current, root);
					current = next;
				}
				return root;
			};

			const unionSqlIds = (firstSqlId, secondSqlId) => {
				if (firstSqlId === undefined || firstSqlId === null || secondSqlId === undefined || secondSqlId === null) {
					return;
				}
				const rootA = findRoot(firstSqlId);
				const rootB = findRoot(secondSqlId);
				if (rootA !== rootB) {
					parentMap.set(rootB, rootA);
				}
			};

			const isFiniteNumber = (value) => typeof value === "number" && Number.isFinite(value);

			const upsertCandidate = (rawRecord) => {
				if (!rawRecord || rawRecord.sqlId === undefined || rawRecord.sqlId === null) {
					return;
				}
				const sqlIdValue = rawRecord.sqlId;
				const existing = wrestlerBySqlId.get(sqlIdValue);
				const normalizedId = rawRecord.id !== undefined && rawRecord.id !== null ? String(rawRecord.id) : null;

				if (!existing) {
					wrestlerBySqlId.set(sqlIdValue, {
						id: normalizedId,
						sqlId: sqlIdValue,
						name: rawRecord.name || "",
						lastTeam: rawRecord.lastTeam || "",
						created: rawRecord.created || null,
						rating: isFiniteNumber(rawRecord.rating) ? rawRecord.rating : null,
						deviation: isFiniteNumber(rawRecord.deviation) ? rawRecord.deviation : null,
						lastEvent: rawRecord.lastEvent || null,
						eventCount: isFiniteNumber(rawRecord.eventCount) ? rawRecord.eventCount : 0,
						isNew: newWrestlerSqlIds.has(sqlIdValue),
						isAlreadySaved: savedWrestlerSqlIds.has(sqlIdValue)
					});
				}
				else {
					if (!existing.id && normalizedId) existing.id = normalizedId;
					if (!existing.name && rawRecord.name) existing.name = rawRecord.name;
					if (!existing.lastTeam && rawRecord.lastTeam) existing.lastTeam = rawRecord.lastTeam;
					if (!existing.created && rawRecord.created) existing.created = rawRecord.created;
					if (existing.rating === null && isFiniteNumber(rawRecord.rating)) existing.rating = rawRecord.rating;
					if (existing.deviation === null && isFiniteNumber(rawRecord.deviation)) existing.deviation = rawRecord.deviation;
					if (!existing.lastEvent && rawRecord.lastEvent) existing.lastEvent = rawRecord.lastEvent;
					if (isFiniteNumber(rawRecord.eventCount) && rawRecord.eventCount > existing.eventCount) {
						existing.eventCount = rawRecord.eventCount;
					}
				}
				ensureNode(sqlIdValue);
			};

			for (const wrestlerItem of wrestlersWithMatches) {
				upsertCandidate(wrestlerItem);
				for (const candidateRecord of wrestlerItem.potentialDuplicates || []) {
					upsertCandidate(candidateRecord);
					unionSqlIds(wrestlerItem.sqlId, candidateRecord.sqlId);
				}
			}

			// Bucket normalized candidates by connected-component root
			const groupMembersMap = new Map();
			for (const [ sqlIdValue, candidateRecord ] of wrestlerBySqlId.entries()) {
				const rootSqlId = findRoot(sqlIdValue);
				if (!groupMembersMap.has(rootSqlId)) {
					groupMembersMap.set(rootSqlId, []);
				}
				groupMembersMap.get(rootSqlId).push(candidateRecord);
			}

			const getValidTimestamp = (dateInput, fallbackValue) => {
				if (!dateInput) return fallbackValue;
				const parsedTime = new Date(dateInput).getTime();
				return Number.isNaN(parsedTime) ? fallbackValue : parsedTime;
			};

			const comparePrimaryCandidate = (candidateA, candidateB) => {
				const eventDiff = (candidateB.eventCount || 0) - (candidateA.eventCount || 0);
				if (eventDiff !== 0) return eventDiff;

				const deviationA = isFiniteNumber(candidateA.deviation) ? candidateA.deviation : Number.POSITIVE_INFINITY;
				const deviationB = isFiniteNumber(candidateB.deviation) ? candidateB.deviation : Number.POSITIVE_INFINITY;
				if (deviationA !== deviationB) return deviationA - deviationB;

				const createdA = getValidTimestamp(candidateA.created, Number.POSITIVE_INFINITY);
				const createdB = getValidTimestamp(candidateB.created, Number.POSITIVE_INFINITY);
				if (createdA !== createdB) return createdA - createdB;

				return (candidateA.sqlId || 0) - (candidateB.sqlId || 0);
			};

			const getLocalDayKey = (dateInput) => {
				if (!dateInput) return "9999-99-99";
				const dateObject = new Date(dateInput);
				if (Number.isNaN(dateObject.getTime())) return "9999-99-99";
				const year = dateObject.getFullYear();
				const month = String(dateObject.getMonth() + 1).padStart(2, "0");
				const day = String(dateObject.getDate()).padStart(2, "0");
				return `${ year }-${ month }-${ day }`;
			};

			const compareTextNonEmptyFirst = (textA, textB) => {
				const normalizedA = String(textA || "").trim().toLowerCase();
				const normalizedB = String(textB || "").trim().toLowerCase();
				if (!normalizedA && !normalizedB) return 0;
				if (!normalizedA) return 1;
				if (!normalizedB) return -1;
				return normalizedA.localeCompare(normalizedB);
			};

			const statePriorityOrder = { SC: 0, NC: 1, GA: 2, TN: 3 };
			const getStateSortKey = (stateInput) => {
				const normalizedState = String(stateInput || "").trim().toUpperCase();
				if (!normalizedState) return { rank: 5, code: "" };
				if (Object.prototype.hasOwnProperty.call(statePriorityOrder, normalizedState)) {
					return { rank: statePriorityOrder[normalizedState], code: normalizedState };
				}
				return { rank: 4, code: normalizedState };
			};

			const processedNewWrestlers = [];
			for (const groupCandidates of groupMembersMap.values()) {
				const sortedCandidates = [ ...groupCandidates ].sort(comparePrimaryCandidate);
				const newCandidates = sortedCandidates.filter(candidate => candidate.isNew);
				const referenceCandidates = newCandidates.length > 0 ? newCandidates : sortedCandidates;

				const earliestNewRecord = [ ...referenceCandidates ].sort((candidateA, candidateB) => {
					const createdA = getValidTimestamp(candidateA.created, Number.POSITIVE_INFINITY);
					const createdB = getValidTimestamp(candidateB.created, Number.POSITIVE_INFINITY);
					if (createdA !== createdB) return createdA - createdB;
					return (candidateA.sqlId || 0) - (candidateB.sqlId || 0);
				})[0];

				const newestNewRecord = [ ...referenceCandidates ].sort((candidateA, candidateB) => {
					const createdA = getValidTimestamp(candidateA.created, Number.NEGATIVE_INFINITY);
					const createdB = getValidTimestamp(candidateB.created, Number.NEGATIVE_INFINITY);
					if (createdA !== createdB) return createdB - createdA;
					return (candidateB.sqlId || 0) - (candidateA.sqlId || 0);
				})[0];

				const rawGroupLastEvent = newestNewRecord.lastEvent || earliestNewRecord.lastEvent || null;
				const groupLastEvent = rawGroupLastEvent
					? {
						...rawGroupLastEvent,
						state: rawGroupLastEvent.state || earliestNewRecord.lastEvent?.state || ""
					}
					: null;

				processedNewWrestlers.push({
					groupId: String(earliestNewRecord.sqlId),
					sqlId: earliestNewRecord.sqlId,
					name: newestNewRecord.name,
					lastTeam: newestNewRecord.lastTeam || earliestNewRecord.lastTeam || "",
					created: earliestNewRecord.created,
					newestCreated: newestNewRecord.created,
					lastEvent: groupLastEvent,
					newWrestlerCount: newCandidates.length,
					recommendedPrimarySqlId: sortedCandidates[0].sqlId,
					candidates: sortedCandidates,
					isSubmitted: newCandidates.length > 0
						? newCandidates.every(candidate => savedWrestlerSqlIds.has(candidate.sqlId))
						: referenceCandidates.every(candidate => savedWrestlerSqlIds.has(candidate.sqlId))
				});
			}

			processedNewWrestlers.sort((groupA, groupB) => {
				const stateKeyA = getStateSortKey(groupA.lastEvent?.state);
				const stateKeyB = getStateSortKey(groupB.lastEvent?.state);
				if (stateKeyA.rank !== stateKeyB.rank) return stateKeyA.rank - stateKeyB.rank;
				const stateCodeComparison = stateKeyA.code.localeCompare(stateKeyB.code);
				if (stateCodeComparison !== 0) return stateCodeComparison;

				const dayComparison = getLocalDayKey(groupA.created).localeCompare(getLocalDayKey(groupB.created));
				if (dayComparison !== 0) return dayComparison;

				const eventComparison = compareTextNonEmptyFirst(groupA.lastEvent?.name, groupB.lastEvent?.name);
				if (eventComparison !== 0) return eventComparison;

				const teamComparison = compareTextNonEmptyFirst(groupA.lastTeam, groupB.lastTeam);
				if (teamComparison !== 0) return teamComparison;

				const nameComparison = compareTextNonEmptyFirst(groupA.name, groupB.name);
				if (nameComparison !== 0) return nameComparison;

				return (groupA.sqlId || 0) - (groupB.sqlId || 0);
			});

			const newestWrestlerAddedDate = wrestlers.length > 0 ? wrestlers[0].created : null;

			const summaryMetrics = {
				newWrestlerCount: wrestlers.length,
				lastWrestlerAddedDate: newestWrestlerAddedDate
			};

			outputResults.status = 200;
			outputResults.data = {
				newWrestlers: processedNewWrestlers,
				existingDuplicates: existingDuplicates,
				summary: summaryMetrics
			};
		}
		catch (error) {
			outputResults.status = 560;
			outputResults.error = error.message;
		}

		return outputResults;
	},

	newwrestlerSave: async (savePayload, serverPath) => {
		const outputResults = {};

		if (!savePayload || !savePayload.primary) {
			outputResults.status = 400;
			outputResults.error = "Missing primary wrestler details to save duplicate group";
			return outputResults;
		}

		try {
			const saveRecord = {
				primary: {
					...savePayload.primary,
					team: savePayload.primary.lastTeam
				},
				duplicates: savePayload.duplicates.map(duplicate => ({
					...duplicate,
					team: duplicate.lastTeam
				})),
				status: "pending"
			};

			const saveResponse = await client.post(`${ serverPath }/data/duplicate`).send({ duplicate: saveRecord });
			outputResults.status = saveResponse.status || 200;
			outputResults.data = saveResponse.body;
		}
		catch (error) {
			outputResults.status = 560;
			outputResults.error = error.message;
		}

		return outputResults;
	},

	newwrestlerDelete: async (recordIdentifier, serverPath) => {
		const outputResults = {};

		if (!recordIdentifier) {
			outputResults.status = 400;
			outputResults.error = "Missing duplicate record identifier to delete";
			return outputResults;
		}

		try {
			const deleteResponse = await client.delete(`${ serverPath }/data/duplicate?id=${ recordIdentifier }`);
			outputResults.status = deleteResponse.status || 200;
			outputResults.data = deleteResponse.body;
		}
		catch (error) {
			outputResults.status = 560;
			outputResults.error = error.message;
		}

		return outputResults;
	},

	wrestlerduplicateLoad: async (serverPath) => {
		const outputResults = {};

		try {
			const schoolResponse = await client.get(`${ serverPath }/data/school`);
			const schoolsList = schoolResponse.body?.schools || schoolResponse.body || [];

			outputResults.status = 200;
			outputResults.data = {
				schools: Array.isArray(schoolsList) ? schoolsList : []
			};
		}
		catch (error) {
			outputResults.status = 560;
			outputResults.error = error.message;
		}

		return outputResults;
	},

	wrestlerduplicateSearch: async (searchCriteria = {}, serverPath) => {
		const outputResults = {};
		const searchNameInput = searchCriteria.searchName ? searchCriteria.searchName.trim() : "";
		const teamNameInput = searchCriteria.teamName ? searchCriteria.teamName.trim() : "";

		if (!searchNameInput && !teamNameInput) {
			outputResults.status = 400;
			outputResults.error = "Please provide either a wrestler name or select a team to search.";
			return outputResults;
		}

		try {
			let queryParameterString = "";
			if (searchNameInput) {
				queryParameterString = `name=${ encodeURIComponent(searchNameInput) }`;
			}
			else if (teamNameInput) {
				queryParameterString = `teamname=${ encodeURIComponent(teamNameInput) }`;
			}

			const wrestlerResponse = await client.get(`${ serverPath }/data/wrestler?${ queryParameterString }`);
			const fetchedWrestlersList = wrestlerResponse.body?.wrestlers || wrestlerResponse.body || [];
			const fetchedWrestlersArray = Array.isArray(fetchedWrestlersList) ? fetchedWrestlersList : [];

			// Sort wrestlers by lastEvent.date descending (newest first)
			fetchedWrestlersArray.sort((wrestlerRecordA, wrestlerRecordB) => {
				const dateRawA = wrestlerRecordA?.lastEvent?.date || wrestlerRecordA?.lastEvent || wrestlerRecordA?.created;
				const dateRawB = wrestlerRecordB?.lastEvent?.date || wrestlerRecordB?.lastEvent || wrestlerRecordB?.created;

				const timestampA = dateRawA ? new Date(dateRawA).getTime() : 0;
				const timestampB = dateRawB ? new Date(dateRawB).getTime() : 0;

				const validTimeA = isNaN(timestampA) ? 0 : timestampA;
				const validTimeB = isNaN(timestampB) ? 0 : timestampB;

				return validTimeB - validTimeA;
			});

			outputResults.status = 200;
			outputResults.data = {
				wrestlers: fetchedWrestlersArray
			};
		}
		catch (error) {
			outputResults.status = 560;
			outputResults.error = error.message;
		}

		return outputResults;
	},

	wrestlerduplicateLookup: async (wrestlerId, serverPath) => {
		const output = {};

		if (!wrestlerId) {
			output.status = 400;
			output.error = "Missing wrestler identifier for duplicate lookup.";
			return output;
		}

		try {
			const duplicatesSearchResponse = await client.post(`${ serverPath }/data/wrestlerduplicates`).send({
				wrestlerids: [ wrestlerId ]
			});
			const wrestler = duplicatesSearchResponse.body?.wrestlers[0];

			// Fetch existing saved duplicates to check submit status
			const duplicatesResponse = await client.get(`${ serverPath }/data/duplicate?status=pending`);
			const existingDuplicates = duplicatesResponse.body?.duplicates || [];

			const savedWrestlerSqlIds = new Set();
			for (const duplicateRecord of existingDuplicates) {
				if (duplicateRecord.primary?.sqlId) {
					savedWrestlerSqlIds.add(duplicateRecord.primary.sqlId);
				}
				for (const duplicateItem of duplicateRecord.duplicates || []) {
					if (duplicateItem?.sqlId) {
						savedWrestlerSqlIds.add(duplicateItem.sqlId);
					}
				}
			}

			const isAlreadySubmitted = savedWrestlerSqlIds.has(wrestler.sqlId);
			output.status = 200;
			output.data = {
				wrestler: {
					id: wrestler.id,
					sqlId: wrestler.sqlId,
					name: wrestler.name,
					lastTeam: wrestler.lastTeam,
					created: wrestler.created,
					potentialDuplicates: wrestler.potentialDuplicates,
					isSubmitted: isAlreadySubmitted
				}
			};
		}
		catch (error) {
			output.status = 560;
			output.error = error.message;
		}

		return output;
	},

	duplicatesLoad: async (serverPath) => {
		const output = {};

		try {
			const duplicatesResponse = await client.get(`${ serverPath }/data/duplicate?status=pending`);
			const existingDuplicates = duplicatesResponse.body?.duplicates || [];

			output.status = 200;
			output.data = {
				existingDuplicates: existingDuplicates,
			};
		}
		catch (error) {
			output.status = 560;
			output.error = error.message;
		}

		return output;
	},

	weeklyEmailLoad: async (serverPath, requestedWeekEndDate) => {
		const output = {
			data: {
				parentEmails: [],
				googleConnected: false,
				googleEmail: "",
				selectedWeekEndDate: "",
				loadDateFormatted: "",
				loadDateLongFormatted: "",
				coachStats: {
					rivalry: [],
					toughTournaments: [],
					showdowns: [],
					upsets: [],
					heatMap: [],
					breakout: [],
					bonus: [],
					forgedFire: [],
					grinder: [],
					ironman: []
				},
				parentStats: {
					upcomingEvents: {
						varsity: [],
						jv: [],
						ms: [],
						girls: []
					},
					dualResults: [],
					placers: [],
					ironman: [],
					forgedFire: [],
					grinder: [],
					breakout: [],
					bonus: []
				}
			}
		};

		try {
			const currentSystemDate = new Date();
			const oneYearAgoLimit = new Date(
				currentSystemDate.getFullYear() - 1,
				currentSystemDate.getMonth(),
				currentSystemDate.getDate(),
				0, 0, 0
			);

			let referenceDate = currentSystemDate;
			if (requestedWeekEndDate && /^\d{4}-\d{2}-\d{2}$/.test(String(requestedWeekEndDate).trim())) {
				const dateSegments = String(requestedWeekEndDate).trim().split("-");
				const parsedYear = parseInt(dateSegments[0], 10);
				const parsedMonth = parseInt(dateSegments[1], 10) - 1;
				const parsedDay = parseInt(dateSegments[2], 10);
				const candidateDate = new Date(parsedYear, parsedMonth, parsedDay, 12, 0, 0);
				if (!isNaN(candidateDate.getTime())) {
					if (candidateDate < oneYearAgoLimit) {
						referenceDate = oneYearAgoLimit;
					} else if (candidateDate > currentSystemDate) {
						referenceDate = currentSystemDate;
					} else {
						referenceDate = candidateDate;
					}
				}
			}

			const monthText = String(referenceDate.getMonth() + 1).padStart(2, "0");
			const dayText = String(referenceDate.getDate()).padStart(2, "0");
			const yearText = String(referenceDate.getFullYear());
			output.data.selectedWeekEndDate = `${yearText}-${monthText}-${dayText}`;
			output.data.loadDateFormatted = `${monthText}/${dayText}/${yearText}`;
			output.data.loadDateLongFormatted = referenceDate.toLocaleDateString("en-US", {
				weekday: "long",
				year: "numeric",
				month: "long",
				day: "numeric"
			});

			// 1. Load Parent Email Contacts
			try {
				const parentEmailsResponse = await client.get(`${serverPath}/data/parentemail`);
				output.data.parentEmails = parentEmailsResponse.body?.parentEmails || [];
			} catch (contactError) {
				console.warn("Error loading parent emails in weeklyEmailLoad:", contactError.message);
			}

			// 2. Check Google OAuth Status
			try {
				const configResponse = await client.get(`${serverPath}/data/serverconfig?key=googleAuth`);
				const serverConfigs = configResponse.body && configResponse.body.serverConfigs;
				if (serverConfigs && serverConfigs.length > 0 && serverConfigs[0].value && serverConfigs[0].value.refreshToken) {
					output.data.googleConnected = true;
					output.data.googleEmail = serverConfigs[0].value.googleEmail || "";
				}
			} catch (googleStatusError) {
				console.warn("Error checking Google status in weeklyEmailLoad:", googleStatusError.message);
			}

			// 3. Date Ranges for Selected Week & Upcoming Week (UTC day boundaries to match midnight-UTC event dates)
			const refYear = referenceDate.getFullYear();
			const refMonth = referenceDate.getMonth();
			const refDay = referenceDate.getDate();
			const todayStart = new Date(Date.UTC(refYear, refMonth, refDay, 0, 0, 0, 0));
			const todayEnd = new Date(Date.UTC(refYear, refMonth, refDay, 23, 59, 59, 999));
			const sixDaysBeforeStart = new Date(Date.UTC(refYear, refMonth, refDay - 6, 0, 0, 0, 0));
			const sevenDaysBeforeStart = new Date(Date.UTC(refYear, refMonth, refDay - 7, 0, 0, 0, 0));
			const sevenDaysAheadEnd = new Date(Date.UTC(refYear, refMonth, refDay + 7, 23, 59, 59, 999));

			const formatIsoDateOnly = (targetDate) => {
				const yearVal = targetDate.getUTCFullYear();
				const monthVal = String(targetDate.getUTCMonth() + 1).padStart(2, "0");
				const dayVal = String(targetDate.getUTCDate()).padStart(2, "0");
				return `${yearVal}-${monthVal}-${dayVal}`;
			};

			const formatSlashDate = (targetDate) => {
				const parsedDate = new Date(targetDate);
				const monthVal = String(parsedDate.getUTCMonth() + 1).padStart(2, "0");
				const dayVal = String(parsedDate.getUTCDate()).padStart(2, "0");
				const yearVal = parsedDate.getUTCFullYear();
				return `${monthVal}/${dayVal}/${yearVal}`;
			};

			// 4. Load Team Schedule Events (Upcoming Events + Past 7 Days Duals)
			let scheduleEvents = [];
			try {
				const scheduleResponse = await client.get(
					`${serverPath}/data/teamevent?startdate=${formatIsoDateOnly(sevenDaysBeforeStart)}&enddate=${formatIsoDateOnly(sevenDaysAheadEnd)}`
				);
				scheduleEvents = scheduleResponse.body?.teamEvents || [];
			} catch (scheduleError) {
				console.warn("Error loading team schedule events in weeklyEmailLoad:", scheduleError.message);
			}

			const sortedUpcomingSchedule = [...scheduleEvents]
				.filter(scheduleItem => {
					if (!scheduleItem.date) return false;
					const itemDate = new Date(scheduleItem.date);
					return itemDate >= todayStart && itemDate <= sevenDaysAheadEnd;
				})
				.sort((firstEvent, secondEvent) => new Date(firstEvent.date) - new Date(secondEvent.date));

			for (const upcomingItem of sortedUpcomingSchedule) {
				const divisionRaw = (upcomingItem.division || "Varsity").trim();
				const formattedEntry = {
					date: formatSlashDate(upcomingItem.date),
					time: upcomingItem.startTime || "",
					event: upcomingItem.name || "",
					location: upcomingItem.location || ""
				};

				if (/^jv/i.test(divisionRaw) || /junior/i.test(divisionRaw)) {
					output.data.parentStats.upcomingEvents.jv.push(formattedEntry);
				} else if (/middle|^ms/i.test(divisionRaw)) {
					output.data.parentStats.upcomingEvents.ms.push(formattedEntry);
				} else if (/girl/i.test(divisionRaw)) {
					output.data.parentStats.upcomingEvents.girls.push(formattedEntry);
				} else {
					output.data.parentStats.upcomingEvents.varsity.push(formattedEntry);
				}
			}

			// 5. Load Schools & Past Week Dual Events
			const [schoolsResponse, weekEventsResponse] = await Promise.all([
				client.get(`${serverPath}/data/school`),
				client.get(`${serverPath}/data/event?eventtype=Dual&startdate=${formatIsoDateOnly(sevenDaysBeforeStart)}&enddate=${todayEnd.toISOString()}`)
			]);

			const allSchools = schoolsResponse.body?.schools || [];
			const rawPastEvents = weekEventsResponse.body?.events || [];

			// 6. Compute Dual Results from Past 7 Days
			const dualScheduleEvents = scheduleEvents.filter(scheduleItem => {
				if (scheduleItem.eventType !== "Dual" || !scheduleItem.date) return false;
				const itemDate = new Date(scheduleItem.date);
				return itemDate >= sevenDaysBeforeStart && itemDate <= todayEnd;
			});

			const dualEventIdsFromSchedule = dualScheduleEvents
				.map(scheduleItem => scheduleItem.eventId ? String(scheduleItem.eventId) : null)
				.filter(Boolean);

			const existingEventById = {};
			for (const eventRecord of rawPastEvents) {
				const recordId = String(eventRecord.id || eventRecord._id || "");
				if (recordId) {
					existingEventById[recordId] = eventRecord;
				}
			}

			const missingDualEventIds = dualEventIdsFromSchedule.filter(eventId => !existingEventById[eventId]);
			if (missingDualEventIds.length > 0) {
				try {
					const extraDualEventsResponse = await client.get(
						`${serverPath}/data/event?ids=${encodeURIComponent(JSON.stringify(missingDualEventIds))}`
					);
					const extraDualEvents = extraDualEventsResponse.body?.events || [];
					for (const extraEvent of extraDualEvents) {
						const extraId = String(extraEvent.id || extraEvent._id || "");
						if (extraId) {
							existingEventById[extraId] = extraEvent;
						}
					}
				} catch (dualFetchError) {
					console.warn("Error fetching linked dual events in weeklyEmailLoad:", dualFetchError.message);
				}
			}

			const processedDualEventIds = new Set();
			const candidateDualRecords = [];

			for (const scheduleDual of dualScheduleEvents) {
				const linkedEvent = scheduleDual.eventId ? existingEventById[String(scheduleDual.eventId)] : null;
				if (linkedEvent && Array.isArray(linkedEvent.matches) && linkedEvent.matches.length > 0) {
					const linkedId = String(linkedEvent.id || linkedEvent._id);
					if (!processedDualEventIds.has(linkedId)) {
						processedDualEventIds.add(linkedId);
						candidateDualRecords.push({
							eventRecord: linkedEvent,
							divisionLabel: scheduleDual.division || extractEventDivision(linkedEvent)
						});
					}
				}
			}

			for (const eventRecord of rawPastEvents) {
				const recordId = String(eventRecord.id || eventRecord._id || "");
				if (eventRecord.eventType === "Dual" && Array.isArray(eventRecord.matches) && eventRecord.matches.length > 0 && !processedDualEventIds.has(recordId)) {
					processedDualEventIds.add(recordId);
					candidateDualRecords.push({
						eventRecord: eventRecord,
						divisionLabel: extractEventDivision(eventRecord)
					});
				}
			}

			for (const dualEntry of candidateDualRecords) {
				const dualEvent = dualEntry.eventRecord;
				let fortMillScore = 0;
				let opponentScore = 0;

				for (const matchItem of dualEvent.matches || []) {
					const winTypeUpper = (matchItem.winType || "").toUpperCase().trim();
					let matchPoints = 3;
					if (winTypeUpper === "DEC") matchPoints = 3;
					else if (winTypeUpper === "MD") matchPoints = 4;
					else if (winTypeUpper === "TF") matchPoints = 5;
					else if (["F", "FALL", "PIN", "FF", "FOR", "FORFEIT", "DQ", "DEF", "DEFAULT"].includes(winTypeUpper)) matchPoints = 6;

					const fortMillWrestler = (matchItem.wrestlers || []).find(wrestlerItem => /fort mill/i.test(wrestlerItem.team || ""));
					const opponentWrestler = (matchItem.wrestlers || []).find(wrestlerItem => !/fort mill/i.test(wrestlerItem.team || ""));

					if (fortMillWrestler && fortMillWrestler.isWinner) {
						fortMillScore += matchPoints;
					} else if (opponentWrestler && opponentWrestler.isWinner) {
						opponentScore += matchPoints;
					}
				}

				const opponentName = extractOpponentTeam(dualEvent);
				if (opponentName && (fortMillScore > 0 || opponentScore > 0)) {
					output.data.parentStats.dualResults.push({
						team: dualEntry.divisionLabel || "Varsity",
						eventDate: formatSlashDate(dualEvent.date),
						opponentName: opponentName,
						fmScore: fortMillScore,
						oppScore: opponentScore
					});
				}
			}

			// 7. Build 5A School Lookup and Filter Past 6-Day Events for Weekly Stats
			const fiveASchoolByLookupName = {};
			let fortMillSchoolId = 71;

			for (const schoolRecord of allSchools) {
				if (/^fort mill$/i.test((schoolRecord.name || "").trim())) {
					fortMillSchoolId = schoolRecord.sqlId || schoolRecord.id || 71;
				}
				if (schoolRecord.classification && /^5a/i.test(schoolRecord.classification.trim())) {
					const schoolInfo = {
						schoolId: schoolRecord.sqlId || schoolRecord.id,
						schoolName: schoolRecord.name,
						region: schoolRecord.region,
						classification: schoolRecord.classification
					};
					if (schoolRecord.name) {
						fiveASchoolByLookupName[schoolRecord.name.toLowerCase().trim()] = schoolInfo;
					}
					for (const aliasName of schoolRecord.lookupNames || []) {
						if (aliasName) {
							fiveASchoolByLookupName[aliasName.toLowerCase().trim()] = schoolInfo;
						}
					}
				}
			}

			// 8. Fetch Validated SC 5A Wrestlers, Their Weekly WrestlerEvents, and Active Rating History
			const fiveATeamLookupNames = Object.keys(fiveASchoolByLookupName);
			const wrestlerById = {};
			const validatedScWrestlerIds = [];
			const ratingHistoryByWrestler = {};

			if (fiveATeamLookupNames.length > 0) {
				const scFiveAWrestlersResponse = await client
					.post(`${serverPath}/data/wrestlerget`)
					.send({
						state: "SC",
						teams: fiveATeamLookupNames,
						select: ["sqlId", "name", "rating", "searchTeams", "ratingHistory"]
					});

				const scFiveAWrestlers = scFiveAWrestlersResponse.body?.wrestlers || [];
				for (const wrestlerRecord of scFiveAWrestlers) {
					const wrestlerIdStr = wrestlerRecord.id ? String(wrestlerRecord.id) : null;
					if (wrestlerIdStr) {
						wrestlerById[wrestlerIdStr] = wrestlerRecord;
						validatedScWrestlerIds.push(wrestlerIdStr);
					}

					if (Array.isArray(wrestlerRecord.ratingHistory) && wrestlerRecord.ratingHistory.length > 0) {
						const sortedHistory = [...wrestlerRecord.ratingHistory].sort(
							(firstItem, secondItem) => new Date(secondItem.periodEndDate) - new Date(firstItem.periodEndDate)
						);
						if (wrestlerRecord.sqlId) {
							ratingHistoryByWrestler[String(wrestlerRecord.sqlId)] = sortedHistory;
						}
						if (wrestlerIdStr) {
							ratingHistoryByWrestler[wrestlerIdStr] = sortedHistory;
						}
					}
				}
			}

			let weekWrestlerEvents = [];
			if (validatedScWrestlerIds.length > 0) {
				const weekWrestlerEventsResponse = await client
					.post(`${serverPath}/data/wrestlereventget`)
					.send({
						startDate: sixDaysBeforeStart.toISOString(),
						endDate: todayEnd.toISOString(),
						wrestlerIds: validatedScWrestlerIds
					});

				weekWrestlerEvents = (weekWrestlerEventsResponse.body?.wrestlerEvents || []).filter(eventRecord => {
					if (!eventRecord.date) return false;
					const eventTime = new Date(eventRecord.date);
					return eventTime >= sixDaysBeforeStart && eventTime <= todayEnd;
				});
			}

			const activeWrestlerIdSet = new Set();
			for (const wrestlerEventRecord of weekWrestlerEvents) {
				const teamLower = (wrestlerEventRecord.searchTeam || wrestlerEventRecord.team || "").toLowerCase().trim();
				if (!teamLower || !fiveASchoolByLookupName[teamLower]) continue;
				if (wrestlerEventRecord.wrestlerId) {
					activeWrestlerIdSet.add(String(wrestlerEventRecord.wrestlerId));
				}
			}

			const activeWrestlerIds = [...activeWrestlerIdSet];
			if (activeWrestlerIds.length > 0) {
				try {
					const ratingsResponse = await client
						.post(`${serverPath}/data/wrestlerratingget`)
						.send({ wrestlerIds: activeWrestlerIds });
					const fetchedRatings = ratingsResponse.body?.wrestlerRatings || [];
					const groupedRatings = {};
					for (const ratingItem of fetchedRatings) {
						const sqlKey = ratingItem.wrestlerSqlId ? String(ratingItem.wrestlerSqlId) : null;
						const mongoKey = ratingItem.wrestlerId ? String(ratingItem.wrestlerId) : null;
						if (sqlKey) {
							if (!groupedRatings[sqlKey]) groupedRatings[sqlKey] = [];
							groupedRatings[sqlKey].push(ratingItem);
						}
						if (mongoKey) {
							if (!groupedRatings[mongoKey]) groupedRatings[mongoKey] = [];
							groupedRatings[mongoKey].push(ratingItem);
						}
					}
					for (const [wrestlerKey, ratingsGroup] of Object.entries(groupedRatings)) {
						ratingsGroup.sort((firstItem, secondItem) => new Date(secondItem.periodEndDate) - new Date(firstItem.periodEndDate));
						ratingHistoryByWrestler[wrestlerKey] = ratingsGroup;
					}
				} catch (ratingHistoryError) {
					console.warn("Error loading wrestler rating history in weeklyEmailLoad:", ratingHistoryError.message);
				}
			}

			// 9. Build EventRatings Records from Validated SC 5A WrestlerEvents (using match.divisionConvert directly)
			const allEventRatingEntries = [];

			for (const wrestlerEventRecord of weekWrestlerEvents) {
				const teamLower = (wrestlerEventRecord.searchTeam || wrestlerEventRecord.team || "").toLowerCase().trim();
				const matchedSchool = fiveASchoolByLookupName[teamLower];
				if (!matchedSchool) continue;

				const wrestlerRecord = wrestlerById[String(wrestlerEventRecord.wrestlerId)] || {};
				const eventIdentifier = wrestlerEventRecord.sqlId || String(wrestlerEventRecord.systemId || wrestlerEventRecord.id || wrestlerEventRecord._id);
				const resolvedWrestlerId = wrestlerEventRecord.wrestlerId || wrestlerRecord.id || null;
				const resolvedWrestlerSqlId = wrestlerEventRecord.wrestlerSqlId !== undefined && wrestlerEventRecord.wrestlerSqlId !== null
					? wrestlerEventRecord.wrestlerSqlId
					: (wrestlerRecord.sqlId !== undefined ? wrestlerRecord.sqlId : null);
				const wrestlerName = wrestlerRecord.name || "";
				const wrestlerKey = String(resolvedWrestlerSqlId || resolvedWrestlerId || wrestlerName || "");

				let resolvedRating = wrestlerRecord.rating !== undefined && wrestlerRecord.rating !== null ? Number(wrestlerRecord.rating) : null;
				let resolvedPeriodEndDate = wrestlerEventRecord.date;

				const wrestlerHistory = (resolvedWrestlerSqlId !== null && resolvedWrestlerSqlId !== undefined && ratingHistoryByWrestler[String(resolvedWrestlerSqlId)])
					|| (resolvedWrestlerId && ratingHistoryByWrestler[String(resolvedWrestlerId)]);
				if (wrestlerHistory && wrestlerHistory.length > 0) {
					const eventTimestamp = new Date(wrestlerEventRecord.date).getTime();
					const matchingPeriodEntry = wrestlerHistory.find(historyEntry => {
						const periodEndTimestamp = new Date(historyEntry.periodEndDate).getTime();
						const periodStartTimestamp = periodEndTimestamp - 6 * 24 * 60 * 60 * 1000;
						return eventTimestamp >= periodStartTimestamp && eventTimestamp <= periodEndTimestamp;
					});
					if (matchingPeriodEntry) {
						resolvedRating = Number(matchingPeriodEntry.rating);
						resolvedPeriodEndDate = matchingPeriodEntry.periodEndDate;
					}
				}

				const eventMatches = wrestlerEventRecord.matches || [];
				for (let matchIndex = 0; matchIndex < eventMatches.length; matchIndex++) {
					const matchItem = eventMatches[matchIndex];
					const divisionConverted = matchItem.divisionConvert || matchItem.division || wrestlerEventRecord.division || "Varsity";
					const weightClass = parseWeightClass(matchItem.weightClass) || parseWeightClass(wrestlerEventRecord.weightClass) || normalizeDualWeightClass(matchItem.weightClass || wrestlerEventRecord.weightClass || "") || "";
					const roundName = matchItem.round || "";
					const winType = matchItem.winType || "";
					const opponentName = matchItem.vs || "";
					const opponentTeam = matchItem.vsTeam || "";
					const opponentRating = matchItem.vsRating !== undefined && matchItem.vsRating !== null ? Number(matchItem.vsRating) : null;
					const opponentKey = String(matchItem.vsSqlId || opponentName || "");
					const isWinner = Boolean(matchItem.isWinner);

					const winnerKeyForMatch = isWinner ? wrestlerKey : opponentKey;
					const loserKeyForMatch = isWinner ? opponentKey : wrestlerKey;
					const sortFallback = matchItem.sort !== undefined && matchItem.sort !== null ? matchItem.sort : matchIndex;
					const matchKey = matchItem.sqlId
						? String(matchItem.sqlId)
						: `${eventIdentifier}|${weightClass}|${roundName || sortFallback}|${winnerKeyForMatch}|${loserKeyForMatch}`;

					allEventRatingEntries.push({
						eventId: eventIdentifier,
						eventDate: wrestlerEventRecord.date,
						eventName: wrestlerEventRecord.name || "",
						schoolId: matchedSchool.schoolId,
						schoolName: matchedSchool.schoolName,
						region: matchedSchool.region,
						isFortMill: matchedSchool.schoolId === fortMillSchoolId || /^fort mill$/i.test(matchedSchool.schoolName),
						matchKey: matchKey,
						division: divisionConverted,
						weightClass: weightClass,
						roundName: roundName,
						winType: winType,
						wrestlerName: wrestlerName,
						wrestlerId: resolvedWrestlerId,
						wrestlerSqlId: resolvedWrestlerSqlId,
						wrestlerKey: wrestlerKey,
						teamName: wrestlerEventRecord.team || "",
						isWinner: isWinner,
						rating: resolvedRating,
						periodEndDate: resolvedPeriodEndDate,
						opponentName: opponentName,
						opponentTeam: opponentTeam,
						opponentRating: opponentRating,
						opponentKey: opponentKey
					});
				}
			}

			// Coach Weekly filters EventRatings to Varsity ('HS') and 'JV'
			const coachEventRatingEntries = allEventRatingEntries.filter(
				entryItem => entryItem.division === "Varsity" || entryItem.division === "HS" || entryItem.division === "JV"
			);

			// 10. Coach Stat: Rivalry Watch (5A Region < 4)
			const rivalrySchoolEvents = {};
			for (const entryItem of coachEventRatingEntries) {
				const regionNumber = parseInt(entryItem.region, 10);
				if (isNaN(regionNumber) || regionNumber >= 4) continue;

				const schoolKey = String(entryItem.schoolId);
				if (!rivalrySchoolEvents[schoolKey]) {
					rivalrySchoolEvents[schoolKey] = {
						region: regionNumber,
						schoolId: entryItem.schoolId,
						schoolName: entryItem.schoolName,
						eventsByName: {},
						wrestlersByKey: {}
					};
				}
				if (!rivalrySchoolEvents[schoolKey].eventsByName[entryItem.eventName]) {
					rivalrySchoolEvents[schoolKey].eventsByName[entryItem.eventName] = new Set();
				}
				rivalrySchoolEvents[schoolKey].eventsByName[entryItem.eventName].add(entryItem.wrestlerKey);

				if (entryItem.rating !== null && entryItem.rating !== undefined) {
					const existingWrestler = rivalrySchoolEvents[schoolKey].wrestlersByKey[entryItem.wrestlerKey];
					if (!existingWrestler || entryItem.rating > existingWrestler.rating) {
						rivalrySchoolEvents[schoolKey].wrestlersByKey[entryItem.wrestlerKey] = {
							wrestlerName: entryItem.wrestlerName,
							weightClass: entryItem.weightClass,
							rating: entryItem.rating
						};
					}
				}
			}

			output.data.coachStats.rivalry = Object.values(rivalrySchoolEvents)
				.sort((firstSchool, secondSchool) => {
					if (firstSchool.region !== secondSchool.region) return firstSchool.region - secondSchool.region;
					return firstSchool.schoolName.localeCompare(secondSchool.schoolName);
				})
				.map(schoolEntry => {
					const formattedEvents = Object.entries(schoolEntry.eventsByName)
						.map(([eventName, wrestlersInEvent]) => ({
							eventName: eventName,
							wrestlerCount: wrestlersInEvent.size
						}))
						.sort((firstEvent, secondEvent) => secondEvent.wrestlerCount - firstEvent.wrestlerCount)
						.map(eventItem => `${eventItem.eventName} (${eventItem.wrestlerCount} wrestlers)`)
						.join(", ");

					const topWrestlersSummary = Object.values(schoolEntry.wrestlersByKey)
						.sort((firstWrestler, secondWrestler) => secondWrestler.rating - firstWrestler.rating)
						.slice(0, 5)
						.map(wrestlerItem => `${wrestlerItem.wrestlerName} (${wrestlerItem.weightClass})`)
						.join(", ");

					return {
						region: schoolEntry.region,
						school: schoolEntry.schoolName,
						details: `* Events: ${formattedEvents}\n\n* Top Wrestlers: ${topWrestlersSummary}`
					};
				});

			// 11. Coach Stat: Toughest Tournaments (Top 5 by 90th Percentile Rating)
			const entriesByEventId = {};
			for (const entryItem of coachEventRatingEntries) {
				const eventKey = String(entryItem.eventId);
				if (!entriesByEventId[eventKey]) {
					entriesByEventId[eventKey] = {
						eventId: entryItem.eventId,
						eventName: entryItem.eventName,
						ratings: [],
						distinctWrestlers: new Set(),
						wrestlersByKey: {}
					};
				}
				entriesByEventId[eventKey].distinctWrestlers.add(entryItem.wrestlerKey);
				if (entryItem.rating !== null && entryItem.rating !== undefined) {
					entriesByEventId[eventKey].ratings.push(entryItem.rating);
					const existingWrestler = entriesByEventId[eventKey].wrestlersByKey[entryItem.wrestlerKey];
					if (!existingWrestler || entryItem.rating > existingWrestler.rating) {
						entriesByEventId[eventKey].wrestlersByKey[entryItem.wrestlerKey] = {
							wrestlerName: entryItem.wrestlerName,
							rating: entryItem.rating
						};
					}
				}
			}

			output.data.coachStats.toughTournaments = Object.values(entriesByEventId)
				.filter(eventGroup => eventGroup.ratings.length > 0)
				.map(eventGroup => {
					const percentile90 = calculatePercentile(eventGroup.ratings, 0.9);
					const topThreeWrestlers = Object.values(eventGroup.wrestlersByKey)
						.sort((firstWrestler, secondWrestler) => secondWrestler.rating - firstWrestler.rating)
						.slice(0, 3)
						.map(wrestlerItem => `- ${wrestlerItem.wrestlerName}`)
						.join("\n");

					return {
						event: eventGroup.eventName,
						wrestlers: eventGroup.distinctWrestlers.size,
						topWrestlers: topThreeWrestlers,
						percentile90: percentile90
					};
				})
				.sort((firstTournament, secondTournament) => secondTournament.percentile90 - firstTournament.percentile90)
				.slice(0, 5)
				.map(({ percentile90, ...tournamentRow }) => tournamentRow);

			// 12. Coach Stats: Showdown Matches & Upset Matches
			const uniqueCoachMatchesByKey = {};
			for (const entryItem of coachEventRatingEntries) {
				if (!entryItem.isWinner) continue;
				if (entryItem.rating === null || entryItem.rating === undefined) continue;
				if (entryItem.opponentRating === null || entryItem.opponentRating === undefined) continue;
				if (!entryItem.opponentName) continue;

				if (!uniqueCoachMatchesByKey[entryItem.matchKey]) {
					uniqueCoachMatchesByKey[entryItem.matchKey] = {
						matchKey: entryItem.matchKey,
						eventId: entryItem.eventId,
						eventName: entryItem.eventName,
						roundName: entryItem.roundName,
						weightClass: entryItem.weightClass,
						winType: entryItem.winType,
						winnerName: entryItem.wrestlerName,
						winnerTeam: entryItem.teamName,
						winnerRating: entryItem.rating,
						winnerKey: entryItem.wrestlerKey,
						loserName: entryItem.opponentName,
						loserTeam: entryItem.opponentTeam,
						loserRating: entryItem.opponentRating,
						loserKey: entryItem.opponentKey,
						ratingSort: entryItem.rating + entryItem.opponentRating,
						ratingDiffAbs: Math.abs(entryItem.rating - entryItem.opponentRating),
						upsetDiff: entryItem.opponentRating - entryItem.rating
					};
				}
			}

			const allCoachMatchDetails = Object.values(uniqueCoachMatchesByKey);

			// Showdowns: ToughestMatchRank = 1 per wrestler (ordered by RatingDiff asc)
			const matchesByParticipant = {};
			for (const matchDetail of allCoachMatchDetails) {
				if (matchDetail.winnerKey) {
					if (!matchesByParticipant[matchDetail.winnerKey]) matchesByParticipant[matchDetail.winnerKey] = [];
					matchesByParticipant[matchDetail.winnerKey].push(matchDetail);
				}
				if (matchDetail.loserKey) {
					if (!matchesByParticipant[matchDetail.loserKey]) matchesByParticipant[matchDetail.loserKey] = [];
					matchesByParticipant[matchDetail.loserKey].push(matchDetail);
				}
			}

			const toughestMatchKeys = new Set();
			for (const participantMatches of Object.values(matchesByParticipant)) {
				participantMatches.sort((firstMatch, secondMatch) => firstMatch.ratingDiffAbs - secondMatch.ratingDiffAbs);
				if (participantMatches.length > 0) {
					toughestMatchKeys.add(participantMatches[0].matchKey);
				}
			}

			output.data.coachStats.showdowns = allCoachMatchDetails
				.filter(matchDetail => toughestMatchKeys.has(matchDetail.matchKey))
				.sort((firstMatch, secondMatch) => {
					if (secondMatch.ratingSort !== firstMatch.ratingSort) return secondMatch.ratingSort - firstMatch.ratingSort;
					return firstMatch.ratingDiffAbs - secondMatch.ratingDiffAbs;
				})
				.slice(0, 10)
				.map((matchDetail, indexPosition) => ({
					rank: indexPosition + 1,
					weightClass: matchDetail.weightClass,
					round: matchDetail.roundName,
					winner: `${matchDetail.winnerName} (${matchDetail.winnerTeam})`,
					loser: `${matchDetail.loserName} (${matchDetail.loserTeam})`,
					winType: matchDetail.winType,
					event: matchDetail.eventName
				}));

			// Upsets: UpsetMatches where LoserRating - WinnerRating > 0, BiggestUpsetRank = 1 per loser
			const upsetMatchesByLoser = {};
			for (const matchDetail of allCoachMatchDetails) {
				if (matchDetail.upsetDiff <= 0 || !matchDetail.loserKey) continue;
				if (!upsetMatchesByLoser[matchDetail.loserKey]) {
					upsetMatchesByLoser[matchDetail.loserKey] = [];
				}
				upsetMatchesByLoser[matchDetail.loserKey].push(matchDetail);
			}

			const biggestUpsetsPerLoser = [];
			for (const loserMatches of Object.values(upsetMatchesByLoser)) {
				loserMatches.sort((firstMatch, secondMatch) => secondMatch.upsetDiff - firstMatch.upsetDiff);
				if (loserMatches.length > 0) {
					biggestUpsetsPerLoser.push(loserMatches[0]);
				}
			}

			output.data.coachStats.upsets = biggestUpsetsPerLoser
				.sort((firstMatch, secondMatch) => secondMatch.loserRating - firstMatch.loserRating)
				.slice(0, 10)
				.map((matchDetail, indexPosition) => ({
					rank: indexPosition + 1,
					weightClass: matchDetail.weightClass,
					round: matchDetail.roundName,
					winner: `${matchDetail.winnerName} (${matchDetail.winnerTeam})`,
					loser: `${matchDetail.loserName} (${matchDetail.loserTeam})`,
					winType: matchDetail.winType,
					event: matchDetail.eventName
				}));

			// 13. Coach Stat: Weight Class Heat Map
			const standardWeightClasses = new Set(["106", "113", "120", "126", "132", "138", "144", "150", "157", "165", "175", "190", "215", "285"]);
			const entriesByWeightClass = {};

			for (const entryItem of coachEventRatingEntries) {
				if (!standardWeightClasses.has(entryItem.weightClass)) continue;
				if (!entriesByWeightClass[entryItem.weightClass]) {
					entriesByWeightClass[entryItem.weightClass] = {
						weightClass: entryItem.weightClass,
						distinctWrestlers: new Set(),
						ratings: []
					};
				}
				entriesByWeightClass[entryItem.weightClass].distinctWrestlers.add(entryItem.wrestlerKey);
				if (entryItem.rating !== null && entryItem.rating !== undefined) {
					entriesByWeightClass[entryItem.weightClass].ratings.push(entryItem.rating);
				}
			}

			const sortedHeatMapGroups = Object.values(entriesByWeightClass)
				.filter(weightGroup => weightGroup.ratings.length > 0)
				.map(weightGroup => {
					const percentile80 = calculatePercentile(weightGroup.ratings, 0.8);
					return {
						weightClass: weightGroup.weightClass,
						wrestlers: weightGroup.distinctWrestlers.size,
						topRating: Math.round(percentile80),
						rawPercentile: percentile80
					};
				})
				.sort((firstWeight, secondWeight) => secondWeight.rawPercentile - firstWeight.rawPercentile);

			let currentHeatMapRank = 1;
			output.data.coachStats.heatMap = sortedHeatMapGroups.map((weightGroup, groupIndex) => {
				if (groupIndex > 0 && weightGroup.rawPercentile < sortedHeatMapGroups[groupIndex - 1].rawPercentile) {
					currentHeatMapRank = groupIndex + 1;
				}
				return {
					rank: currentHeatMapRank,
					weightClass: weightGroup.weightClass,
					wrestlers: weightGroup.wrestlers,
					topRating: weightGroup.topRating
				};
			});

			// 14. Coach & Parent Individual Fort Mill Highlights
			const coachFortMillMatches = coachEventRatingEntries
				.filter(entryItem => entryItem.isFortMill)
				.map(entryItem => ({
					...entryItem,
					division: entryItem.division === "Varsity" ? "HS" : entryItem.division
				}));

			const coachHighlights = computeFortMillWeeklyHighlights(coachFortMillMatches, ratingHistoryByWrestler, true);
			output.data.coachStats.ironman = coachHighlights.ironman;
			output.data.coachStats.bonus = coachHighlights.bonus;
			output.data.coachStats.forgedFire = coachHighlights.forgedFire;
			output.data.coachStats.grinder = coachHighlights.grinder;
			output.data.coachStats.breakout = coachHighlights.breakout;

			const parentFortMillMatches = allEventRatingEntries.filter(entryItem => entryItem.isFortMill);
			const parentHighlights = computeFortMillWeeklyHighlights(parentFortMillMatches, ratingHistoryByWrestler, false);
			output.data.parentStats.ironman = parentHighlights.ironman;
			output.data.parentStats.bonus = parentHighlights.bonus;
			output.data.parentStats.forgedFire = parentHighlights.forgedFire;
			output.data.parentStats.grinder = parentHighlights.grinder;
			output.data.parentStats.breakout = parentHighlights.breakout;

			// 15. Parent Stat: Placers
			const placersRows = [];
			const seenPlacerKeys = new Set();
			for (const entryItem of parentFortMillMatches) {
				const roundLower = (entryItem.roundName || "").toLowerCase().trim();
				let placeLabel = null;
				if (roundLower.startsWith("1st place") || roundLower === "finals") {
					placeLabel = entryItem.isWinner ? "1st Place" : "2nd Place";
				} else if (roundLower.startsWith("3rd place")) {
					placeLabel = entryItem.isWinner ? "3rd Place" : "4th Place";
				} else if (roundLower.startsWith("5th place")) {
					placeLabel = entryItem.isWinner ? "5th Place" : "6th Place";
				} else if (roundLower.startsWith("7th place")) {
					placeLabel = entryItem.isWinner ? "7th Place" : "8th Place";
				}

				if (placeLabel) {
					const dedupeKey = `${entryItem.division}|${placeLabel}|${entryItem.wrestlerName}`;
					if (!seenPlacerKeys.has(dedupeKey)) {
						seenPlacerKeys.add(dedupeKey);
						placersRows.push({
							division: entryItem.division,
							place: placeLabel,
							wrestler: entryItem.wrestlerName
						});
					}
				}
			}

			placersRows.sort((firstPlacer, secondPlacer) => {
				if (firstPlacer.division !== secondPlacer.division) return firstPlacer.division.localeCompare(secondPlacer.division);
				if (firstPlacer.place !== secondPlacer.place) return firstPlacer.place.localeCompare(secondPlacer.place);
				return firstPlacer.wrestler.localeCompare(secondPlacer.wrestler);
			});
			output.data.parentStats.placers = placersRows;

			output.status = 200;
		} catch (error) {
			output.status = 560;
			output.error = error.message;
		}

		return output;
	},

	weeklyEmailGenerate: async (audienceType, statsData, additionalInputs = []) => {
		const geminiApiKey = config.geminiAPIKey;
		if (!geminiApiKey) {
			return { error: "GEMINI_API_KEY not configured", status: 500 };
		}

		const geminiEndpoint = `https://generativelanguage.googleapis.com/v1beta/models/${ config.geminiModel }:generateContent?key=${geminiApiKey}`;
		const validAdditionalSections = (additionalInputs || []).filter(
			inputItem => (inputItem.title && inputItem.title.trim()) || (inputItem.content && inputItem.content.trim())
		);

		let formattedAdditionalPrompt = "";
		if (validAdditionalSections.length > 0) {
			formattedAdditionalPrompt = validAdditionalSections
				.map(inputItem => {
					const headerTitle = (inputItem.title || "").trim();
					const bodyText = (inputItem.content || "").trim();
					return headerTitle ? `${headerTitle}\n${bodyText}` : bodyText;
				})
				.join("\n---\n");
		}

		let promptText = "";
		let defaultSubject = "";
		let activeTemplateCss = "";

		if (audienceType === "coach") {
			const coachStats = (statsData && statsData.coachStats) ? statsData.coachStats : (statsData || {});
			const loadDateFormatted = (statsData && statsData.loadDateFormatted) || new Date().toLocaleDateString("en-US");
			defaultSubject = `Weekly Email Analysis - ${loadDateFormatted}`;

			const coachTemplateCss = `body {
	font-family: -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, Helvetica, Arial, sans-serif, "Apple Color Emoji", "Segoe UI Emoji", "Segoe UI Symbol";
	line-height: 1.6;
	color: #333;
	margin: 0;
	padding: 0;
}
.container {
	width: 100%;
	max-width: 800px;
	margin: 0 auto;
	border: 1px solid #ddd;
	border-radius: 8px;
	padding: 24px;
	background-color: #ffffff;
	box-sizing: border-box;
}
h2 {
	color: #1a237e;
	border-bottom: 2px solid #eeeeee;
	padding-bottom: 8px;
}
h3 {
	color: #0d47a1;
	margin-top: 30px;
}
p {
	margin-bottom: 15px;
}
.table-responsive-wrapper {
	overflow-x: auto;
	-webkit-overflow-scrolling: touch;
}
table {
	width: 100%;
	border-collapse: collapse;
	margin-bottom: 20px;
	border-radius: 6px;
	overflow: hidden;
	box-shadow: 0 2px 4px rgba(0,0,0,0.05);
	min-width: 500px; 
}
th, td {
	border: 1px solid #ddd;
	padding: 10px;
	text-align: left;
}
th {
	background-color: #4a5568;
	color: #ffffff;
	font-weight: bold;
	white-space: nowrap;
}
tr:nth-child(even) {
	background-color: #f7fafc;
}
tr:hover {
	background-color: #edf2f7;
}
.heatmap-grid {
	display: grid;
	grid-template-columns: repeat(auto-fill, minmax(100px, 1fr));
	gap: 8px;
	margin-bottom: 20px;
}
.heatmap-cell {
	border: 1px solid #ddd;
	border-radius: 6px;
	padding: 12px 8px;
	text-align: center;
	color: #2D3748;
	box-shadow: 0 1px 2px rgba(0,0,0,0.04);
	font-weight: 500;
}
.heatmap-cell-wc {
	font-size: 18px;
	font-weight: bold;
	display: block;
}
.heatmap-cell-val {
	font-size: 14px;
	display: block;
	margin-top: 4px;
}
.legend {
	display: flex;
	justify-content: space-between;
	align-items: center;
	font-size: 13px;
	color: #555;
	margin-bottom: 15px;
	padding: 8px 12px;
	background-color: #f7fafc;
	border-radius: 6px;
}
.legend-item {
	display: flex;
	align-items: center;
}
.legend-box {
	display: inline-block;
	width: 15px;
	height: 15px;
	border: 1px solid #ccc;
	margin-right: 6px;
	border-radius: 3px;
}
.region-header th {
	background-color: #edf2f7;
	color: #1a237e;
	text-align: left;
	font-weight: bold;
	padding: 10px;
	white-space: nowrap;
}
.header {
	font-size: 24px;
	font-weight: bold;
	color: #1a237e;
	margin-bottom: 10px;
}
.subject {
	font-size: 18px;
	font-weight: 600;
	color: #555;
	margin-bottom: 20px;
}
.footer {
	margin-top: 30px;
	font-size: 14px;
	color: #777;
}
@media (max-width: 640px) {
	body {
		-webkit-text-size-adjust: 100%;
	}
	.container {
		padding: 15px;
		border: none;
		border-radius: 0;
	}
	.heatmap-grid {
		grid-template-columns: repeat(auto-fill, minmax(90px, 1fr));
		gap: 6px;
	}
	.legend {
		flex-direction: column;
		gap: 8px;
		align-items: flex-start;
	}
	.region-header th {
		white-space: normal;
	}
	table {
		min-width: 450px;
	}
}`;
			activeTemplateCss = coachTemplateCss;

			const rivalryHtml = buildHtmlTable(coachStats.rivalry || [], [
				{ key: "region", label: "Region" },
				{ key: "school", label: "school" },
				{ key: "details", label: "" }
			]);
			const toughTournamentHtml = buildHtmlTable(coachStats.toughTournaments || [], [
				{ key: "event", label: "Event" },
				{ key: "wrestlers", label: "Wrestlers" },
				{ key: "topWrestlers", label: "Top Wrestlers" }
			]);
			const showdownsHtml = buildHtmlTable(coachStats.showdowns || [], [
				{ key: "rank", label: "Rank" },
				{ key: "weightClass", label: "Weight Class" },
				{ key: "round", label: "Round" },
				{ key: "winner", label: "Winner" },
				{ key: "loser", label: "Loser" },
				{ key: "winType", label: "WinType" },
				{ key: "event", label: "Event" }
			]);
			const upsetsHtml = buildHtmlTable(coachStats.upsets || [], [
				{ key: "rank", label: "Rank" },
				{ key: "weightClass", label: "Weight Class" },
				{ key: "round", label: "Round" },
				{ key: "winner", label: "Winner" },
				{ key: "loser", label: "Loser" },
				{ key: "winType", label: "WinType" },
				{ key: "event", label: "Event" }
			]);
			const heatMapHtml = buildHtmlTable(coachStats.heatMap || [], [
				{ key: "rank", label: "Rank" },
				{ key: "weightClass", label: "Weight Class" },
				{ key: "wrestlers", label: "Wrestlers" },
				{ key: "topRating", label: "Top Rating" }
			]);
			const breakoutHtml = buildHtmlTable(coachStats.breakout || [], [
				{ key: "division", label: "Division" },
				{ key: "rank", label: "Rank" },
				{ key: "wrestler", label: "Wrestler" },
				{ key: "keyWins", label: "Key Wins" }
			]);
			const bonusHtml = buildHtmlTable(coachStats.bonus || [], [
				{ key: "division", label: "Division" },
				{ key: "rank", label: "Rank" },
				{ key: "wrestler", label: "Wrestler" },
				{ key: "bonusPoints", label: "Bonus Points" }
			]);
			const forgedHtml = buildHtmlTable(coachStats.forgedFire || [], [
				{ key: "division", label: "Division" },
				{ key: "rank", label: "Rank" },
				{ key: "wrestler", label: "Wrestler" },
				{ key: "opponents", label: "Opponents" }
			]);
			const grinderHtml = buildHtmlTable(coachStats.grinder || [], [
				{ key: "division", label: "Division" },
				{ key: "rank", label: "Rank" },
				{ key: "wrestler", label: "Wrestler" },
				{ key: "consiMatches", label: "Consi Matches" }
			]);
			const ironmanHtml = buildHtmlTable(coachStats.ironman || [], [
				{ key: "division", label: "Division" },
				{ key: "rank", label: "Rank" },
				{ key: "wrestler", label: "Wrestler" },
				{ key: "matches", label: "Matches" }
			]);

			promptText = `
You are an analyst for the coach of the fort mill high school wrestling team, the Fort Mill Yellow Jackets. Your task is to analyze the results from the past week and provide insights for the coach using the data provided.

Here are your instructions:
- Create a well formatted email using HTML.
- The entire response should be a single HTML document.
- In the HTML <head>, you must include a <style> tag and copy the contents of the **Email CSS** section into it. This is critical for correct formatting.
- Use the classes defined in **Email CSS** (such as \`.container\`, \`.header\`, \`.table-responsive-wrapper\`, \`.heatmap-grid\`, \`.heatmap-cell\`, \`.legend\`, \`.region-header\`, and \`.footer\`) to structure and style the email.
- The HTML should be responsive for both mobile or desktop viewing. Use divs around tables to allow horizontal scrolling.
- Create a section for each dataset.
- For the Rivalry Tournaments, add the class \`region-header\` to the \`<thead>\` tag of the table.
- For the Heat Map, apply color coding to the cells based on the values (green for easy, red for tough).
- Each section should build on each other.
- Provide commentary for each section with highlights, callouts, and insights.
- Make it fun by adding emoji
- Conclude with support for the Yellow Jackets and don't sign your name.
- Don't include a subject.
${formattedAdditionalPrompt ? `\n---\n** Additional Information **\n${formattedAdditionalPrompt}\n` : ""}
---
** Email CSS **

${coachTemplateCss}

---
** Team Insights **
---
Rivalry Watch
${rivalryHtml}
---	
Toughest Tournaments
${toughTournamentHtml}
---
Showdown Matches
${showdownsHtml}
---
Upset Matches
${upsetsHtml}
---
Weight Class Heat Map
${heatMapHtml}
---
Breakout Wrestler
${breakoutHtml}
---
Bonus Points
${bonusHtml}
---
Forged in Fire
${forgedHtml}
---
Grinder
${grinderHtml}
---
Ironman
${ironmanHtml}
---
`;
		} else {
			const parentStats = (statsData && statsData.parentStats) ? statsData.parentStats : (statsData || {});
			const loadDateFormatted = (statsData && statsData.loadDateFormatted) || new Date().toLocaleDateString("en-US");
			const loadDateLong = (statsData && statsData.loadDateLongFormatted) || new Date().toLocaleDateString("en-US", {
				weekday: "long",
				year: "numeric",
				month: "long",
				day: "numeric"
			});
			defaultSubject = `FM Wrestling Weekly Email - ${loadDateFormatted}`;

			const parentTemplateCss = `/* --- Base Styles --- */
body {
margin: 0;
padding: 0;
font-family: Arial, sans-serif;
line-height: 1.6;
background-color: #f4f4f4;
}
table {
border-collapse: collapse;
border-spacing: 0;
}
/* --- Wrapper --- */
.wrapper-table {
width: 100%;
border: 0;
padding: 0;
margin: 0;
background-color: #f4f4f4;
}
.wrapper-cell {
text-align: center;
}
.content-table {
width: 100%;
max-width: 600px;
margin: 0 auto;
background-color: #ffffff;
}
/* --- Header --- */
.header {
background-color: #1158AD;
color: #FFFFFF;
padding: 20px 30px;
text-align: center;
}
.header h1 {
margin: 0;
font-size: 28px;
}
.header-subtext {
margin: 5px 0 0;
font-size: 18px;
color: #F0BF1A;
font-weight: bold;
}
/* --- Main Content --- */
.main-content {
padding: 30px 20px;
}
.main-content > p {
font-size: 16px;
margin-bottom: 25px;
}
h2,
h2.section-title {
color: #1158AD;
border-bottom: 2px solid #F0BF1A;
padding-bottom: 5px;
margin-top: 30px;
}
h2.section-title.first {
margin-top: 0;
}
p.section-intro {
font-size: 16px;
margin-bottom: 20px;
}
/* --- Tables --- */
.table-wrapper {
overflow-x: auto;
margin-bottom: 20px;
}
.data-table,
.table {
width: 100%;
border: 1px solid #ddd;
margin-bottom: 20px;
}
.data-table thead,
.table thead {
background-color: #f9f9f9;
}
.data-table th,
.data-table td,
.table th,
.table td {
border: 1px solid #ddd;
padding: 10px;
}
.data-table th,
.table th {
text-align: left;
color: #1158AD;
background-color: #f9f9f9;
}
.data-table td,
.table td {
vertical-align: top;
}
/* --- Performance --- */
h3,
h3.performance-title {
color: #1158AD;
margin-top: 25px;
margin-bottom: 10px;
}
p.commentary {
font-style: italic;
margin-bottom: 15px;
color: #555;
font-size: 16px;
}
/* --- Footer --- */
.footer {
background-color: #F0BF1A;
color: #1158AD;
padding: 20px 30px;
text-align: center;
font-weight: bold;
font-size: 20px;
}
.footer p {
margin: 0;
}
/* --- Utilities --- */
.text-center { text-align: center; }
.win { font-weight: bold; color: green; }
.loss { color: red; }
/* --- Responsive --- */
@media screen and (max-width: 600px) {
.content-table {
	width: 100% !important;
	max-width: 100% !important;
}
.main-content {
	padding: 20px 15px;
}
.header {
	padding: 20px;
}
.header h1 {
	font-size: 24px;
}
.header-subtext {
	font-size: 16px;
}
}`;
			activeTemplateCss = parentTemplateCss;

			const upcomingEvents = parentStats.upcomingEvents || {};
			const dualResults = parentStats.dualResults || [];
			const placers = parentStats.placers || [];
			const ironman = parentStats.ironman || [];
			const forgedFire = parentStats.forgedFire || [];
			const grinder = parentStats.grinder || [];
			const hasPerformanceHighlights = placers.length > 0 || ironman.length > 0 || forgedFire.length > 0 || grinder.length > 0;

			const scheduleColumns = [
				{ key: "date", label: "date" },
				{ key: "time", label: "time" },
				{ key: "event", label: "event" },
				{ key: "location", label: "location" }
			];

			promptText = `
You are a team parent with the fort mill high school wrestling team, the Fort Mill Yellow Jackets. Your task is to create a weekly email for ${loadDateLong} using the data provided that is clear and informative.

Here are your instructions:
- Create a well formatted email using HTML.
- The entire response should be a single HTML document.
- In the HTML <head>, you must include a <style> tag and copy the contents of the **Email CSS** section into it. This is critical for correct formatting.
- Use the classes defined in **Email CSS** (such as \`.wrapper-table\`, \`.content-table\`, \`.header\`, \`.header-subtext\`, \`.main-content\`, \`h2.section-title\`, \`.table-wrapper\`, \`.data-table\`, \`h3.performance-title\`, \`p.commentary\`, and \`.footer\`) to structure and style the email.
- The HTML should be responsive for both mobile or desktop viewing. Use divs around tables to allow horizontal scrolling.
- Create a section for each dataset.
- Each section should build on each other.
- For the performance highlights, create a separate table for each division, and don't call them awards (this is not from the coach)
- Provide commentary for each section with highlights, and callouts.
- Make it fun by adding emoji
- Don't include a subject.

Email Structure
- Upcoming Events`;

			if (dualResults.length > 0) {
				promptText += `\n- Dual Results`;
			}
			if (formattedAdditionalPrompt) {
				promptText += `\n- Additional Information\n`;
			}
			if (hasPerformanceHighlights) {
				promptText += `\n- Performance Highlights\n`;
			}

			promptText += `
---

** Email CSS **

${parentTemplateCss}

---

Upcoming Events

Varsity
${buildHtmlTable(upcomingEvents.varsity || [], scheduleColumns)}
`;

			if ((upcomingEvents.jv || []).length > 0) {
				promptText += `\nJV\n${buildHtmlTable(upcomingEvents.jv, scheduleColumns)}\n`;
			}
			if ((upcomingEvents.ms || []).length > 0) {
				promptText += `\nMiddle School\n${buildHtmlTable(upcomingEvents.ms, scheduleColumns)}\n`;
			}
			if ((upcomingEvents.girls || []).length > 0) {
				promptText += `\nGirls\n${buildHtmlTable(upcomingEvents.girls, scheduleColumns)}\n`;
			}

			if (dualResults.length > 0) {
				const dualHtml = buildHtmlTable(dualResults, [
					{ key: "team", label: "team" },
					{ key: "eventDate", label: "eventDate" },
					{ key: "opponentName", label: "opponentName" },
					{ key: "fmScore", label: "fmScore" },
					{ key: "oppScore", label: "oppScore" }
				]);
				promptText += `\n---\n\nDual Results\n${dualHtml}\n`;
			}

			if (formattedAdditionalPrompt) {
				promptText += `\n---\n\nAdditional Information \n\n${formattedAdditionalPrompt}\n`;
			}

			if (hasPerformanceHighlights) {
				promptText += `\n---\n\n** Individual Performance Highlights **\n`;

				if (placers.length > 0) {
					const placersHtml = buildHtmlTable(placers, [
						{ key: "division", label: "Division" },
						{ key: "place", label: "Place" },
						{ key: "wrestler", label: "Wrestler" }
					]);
					promptText += `\n---\nPlacers\n${placersHtml}\n\n---\n`;
				}

				if (ironman.length > 0) {
					const ironmanHtml = buildHtmlTable(ironman, [
						{ key: "division", label: "Division" },
						{ key: "wrestler", label: "Wrestler" },
						{ key: "matches", label: "Matches" }
					]);
					promptText += `\n---\nIronman\n${ironmanHtml}\n`;
				}

				if (forgedFire.length > 0) {
					const forgedHtml = buildHtmlTable(forgedFire, [
						{ key: "division", label: "Division" },
						{ key: "wrestler", label: "Wrestler" },
						{ key: "opponents", label: "Opponents" }
					]);
					promptText += `\n---\nForged in Fire\n${forgedHtml}\n`;
				}

				if (grinder.length > 0) {
					const grinderHtml = buildHtmlTable(grinder, [
						{ key: "division", label: "Division" },
						{ key: "wrestler", label: "Wrestler" },
						{ key: "consiMatches", label: "Consi Matches" }
					]);
					promptText += `\n---\nGrinder\n${grinderHtml}\n---\n`;
				}
			}
		}

		const requestPayload = { contents: [{ parts: [{ text: promptText }] }] };

		try {
			const geminiResponse = await client
				.post(geminiEndpoint)
				.send(requestPayload)
				.set("Content-Type", "application/json");

			if (geminiResponse.status === 200 && geminiResponse.body?.candidates?.[0]?.content?.parts?.[0]?.text) {
				let generatedHtml = geminiResponse.body.candidates[0].content.parts[0].text.trim();
				if (generatedHtml.startsWith("```html")) {
					generatedHtml = generatedHtml.slice(7);
				} else if (generatedHtml.startsWith("```")) {
					generatedHtml = generatedHtml.slice(3);
				}
				if (generatedHtml.endsWith("```")) {
					generatedHtml = generatedHtml.slice(0, -3);
				}
				return { html: generatedHtml.trim(), subject: defaultSubject, css: activeTemplateCss };
			}
			return { error: `Gemini API returned status ${geminiResponse.status}`, status: 580 };
		} catch (error) {
			if (isGeminiQuotaError(error)) {
				return { error: "AI quota for the day has been exceeded", status: 429 };
			}
			if (isGeminiOverloadedError(error)) {
				return { error: "AI service is temporarily overloaded. Please try again later.", status: 503 };
			}
			return { error: error.message, status: 580 };
		}
	},

	weeklyEmailSend: async (serverPath, recipientEmails, subject, bodyHtml, attachments = []) => {
		try {
			if (!recipientEmails || recipientEmails.length === 0) {
				return { error: "Please select at least one recipient email", status: 400 };
			}
			if (!bodyHtml || !bodyHtml.trim()) {
				return { error: "Email body cannot be empty", status: 400 };
			}

			const authResult = await getGoogleOAuthClient(serverPath);
			if (authResult.error) {
				return { error: authResult.error, status: authResult.status || 401 };
			}

			const gmailClient = google.gmail({ version: "v1", auth: authResult.authClient });
			const mimeBoundary = `----=_Part_${Math.random().toString().slice(2)}`;
			const sanitizedSubject = String(subject || "Fort Mill Wrestling Weekly Email")
				.replace(/[•–—]/g, "-")
				.replace(/[^\x20-\x7E]/g, "")
				.replace(/\s+/g, " ")
				.trim();

			const extractedStyleBlocks = [];
			const bodyWithoutStyleTags = String(bodyHtml).replace(/<style[^>]*>([\s\S]*?)<\/style>/gi, (_, styleInnerContent) => {
				if (styleInnerContent && styleInnerContent.trim()) {
					extractedStyleBlocks.push(styleInnerContent.trim());
				}
				return "";
			});

			let completeHtmlDocument = bodyHtml;
			if (!/<html[\s>]/i.test(bodyHtml)) {
				const combinedStyleTag = extractedStyleBlocks.length > 0
					? `<style>\n${extractedStyleBlocks.join("\n")}\n</style>`
					: "";
				completeHtmlDocument = `<!DOCTYPE html>\n<html>\n<head>\n<meta charset="UTF-8">\n<meta name="viewport" content="width=device-width, initial-scale=1.0">\n${combinedStyleTag}\n</head>\n<body>\n${bodyWithoutStyleTags.trim()}\n</body>\n</html>`;
			}

			const base64HtmlBody = Buffer.from(completeHtmlDocument, "utf-8").toString("base64");

			const attachmentLines = [];
			if (Array.isArray(attachments) && attachments.length > 0) {
				for (const attachmentItem of attachments) {
					if (!attachmentItem || !attachmentItem.contentBuffer) continue;
					const rawBase64 = Buffer.isBuffer(attachmentItem.contentBuffer)
						? attachmentItem.contentBuffer.toString("base64")
						: Buffer.from(attachmentItem.contentBuffer).toString("base64");
					const wrappedBase64 = rawBase64.replace(/.{1,76}/g, "$&\r\n").trim();
					const safeFilename = String(attachmentItem.filename || "attachment.pdf").replace(/["\r\n]/g, "");
					const safeMimeType = String(attachmentItem.mimeType || "application/pdf").replace(/[\r\n]/g, "");

					attachmentLines.push(`--${mimeBoundary}`);
					attachmentLines.push(`Content-Type: ${safeMimeType}; name="${safeFilename}"`);
					attachmentLines.push(`Content-Disposition: attachment; filename="${safeFilename}"`);
					attachmentLines.push("Content-Transfer-Encoding: base64");
					attachmentLines.push("");
					attachmentLines.push(wrappedBase64);
					attachmentLines.push("");
				}
			}

			const emailLines = [
				`Subject: ${sanitizedSubject || "Fort Mill Wrestling Weekly Email"}`,
				`Bcc: ${recipientEmails.join(",")}`,
				"MIME-Version: 1.0",
				`Content-Type: multipart/mixed; boundary="${mimeBoundary}"`,
				"",
				`--${mimeBoundary}`,
				'Content-Type: text/html; charset="UTF-8"',
				"Content-Transfer-Encoding: base64",
				"",
				base64HtmlBody,
				"",
				...attachmentLines,
				`--${mimeBoundary}--`
			];

			const rawEmailContent = emailLines.join("\r\n");
			const base64EncodedEmail = Buffer.from(rawEmailContent).toString("base64url");

			await gmailClient.users.messages.send({
				userId: "me",
				requestBody: {
					raw: base64EncodedEmail
				}
			});

			return { success: true, message: "Weekly email sent successfully" };
		} catch (error) {
			return { error: error.message, status: 500 };
		}
	}

};

export default api;
