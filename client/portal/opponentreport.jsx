import React, { useEffect, useState } from "react";
import ReactDOM from "react-dom/client";
import Nav from "./nav.jsx";
import "./include/index.css";
import "./include/opponentreport.css";

const standardWeightClasses = ["106", "113", "120", "126", "132", "138", "144", "150", "157", "165", "175", "190", "215", "285"];

const parseWeightClass = (rawWeightClass) => {
	if (!rawWeightClass) return null;
	const rawString = rawWeightClass.toString().trim();
	if (!rawString) return null;
	if (/\b(?:hwt|hvwt|heavy\s*weight)\b/i.test(rawString)) return "285";
	const standardMatch = rawString.match(/(?:^|\D)(106|113|120|126|132|138|144|150|157|165|175|190|215|285)(?:\D|$)/);
	if (standardMatch) return standardMatch[1];
	const numericMatch = rawString.match(/\d{2,3}/);
	return numericMatch ? numericMatch[0] : null;
};

const getEventWeightClass = (eventItem) => {
	if (!eventItem) return null;
	const directWeight = parseWeightClass(eventItem.weightClass);
	if (directWeight) return directWeight;
	for (const matchItem of (eventItem.matches || [])) {
		const matchWeight = parseWeightClass(matchItem.weightClass);
		if (matchWeight) return matchWeight;
	}
	return null;
};

const parseDateValue = (dateInput) => {
	if (!dateInput) return null;
	if (dateInput instanceof Date) return dateInput;
	return new Date(dateInput);
};

const matchesDivision = (rawDivision, targetDivision) => {
	if (!rawDivision) return false;
	const cleanDiv = rawDivision.trim();
	
	if (targetDivision === "Varsity") {
		return /(varsity|hs|high school)/i.test(cleanDiv) && !/jv|junior|ms|middle|girls/i.test(cleanDiv);
	} else if (targetDivision === "JV") {
		return /(jv|junior varsity)/i.test(cleanDiv);
	} else if (targetDivision === "Girls") {
		return /(girls|women)/i.test(cleanDiv);
	} else if (targetDivision === "Middle School") {
		return /(ms|middle school|junior high)/i.test(cleanDiv);
	}
	return cleanDiv.toLowerCase() === targetDivision.toLowerCase();
};

const eventMatchesDivision = (eventItem, targetDivision) => {
	const eventDivision = eventItem.divisionConvert || eventItem.division;
	if (eventDivision && matchesDivision(eventDivision, targetDivision)) return true;

	return (eventItem.matches || []).some(matchItem => {
		const matchDivision = matchItem.divisionConvert || eventItem.divisionConvert || matchItem.division;
		return matchDivision && matchesDivision(matchDivision, targetDivision);
	});
};

const StatusBadgeWithTooltip = ({ statusLabel, winPercentage }) => {
	const [showTooltip, setShowTooltip] = useState(false);

	const statusClass = statusLabel.toLowerCase();

	const handleToggle = (event) => {
		event.stopPropagation();
		setShowTooltip(previous => !previous);
	};

	return (
		<div
			className="status-badge-container"
			onMouseEnter={() => setShowTooltip(true)}
			onMouseLeave={() => setShowTooltip(false)}
			onClick={handleToggle}
		>
			<span className={`status-badge ${statusClass}`}>
				{statusLabel}
			</span>

			{showTooltip && (
				<div className="status-definition-tooltip" onClick={(e) => e.stopPropagation()}>
					<div className="tooltip-header-title">Weight Class Status Definitions</div>
					<div className="tooltip-def-row">
						<span className="status-badge powerhouse">Powerhouse</span>
						<span className="tooltip-def-text">&gt; 75% Win Rate</span>
					</div>
					<div className="tooltip-def-row">
						<span className="status-badge stable">Stable</span>
						<span className="tooltip-def-text">50% – 75% Win Rate</span>
					</div>
					<div className="tooltip-def-row">
						<span className="status-badge wip">WIP</span>
						<span className="tooltip-def-text">Work in Progress (&lt; 50% Win Rate)</span>
					</div>
				</div>
			)}
		</div>
	);
};

const OpponentReport = () => {
	const todayDate = new Date();
	const currentYear = todayDate.getFullYear();
	const currentMonth = todayDate.getMonth();
	const seasonStartYear = currentMonth >= 8 ? currentYear : currentYear - 1;

	const availableSeasons = [
		{ name: `${seasonStartYear.toString().slice(-2)}-${(seasonStartYear + 1).toString().slice(-2)}`, startYear: seasonStartYear },
		{ name: `${(seasonStartYear - 1).toString().slice(-2)}-${seasonStartYear.toString().slice(-2)}`, startYear: seasonStartYear - 1 }
	];

	const [pageActive, setPageActive] = useState(false);
	const [isLoading, setIsLoading] = useState(true);
	const [isSelectLoading, setIsSelectLoading] = useState(false);
	const [loggedInUser, setLoggedInUser] = useState(null);

	const [opponentGroups, setOpponentGroups] = useState([]);
	const [allSchools, setAllSchools] = useState([]);
	const [selectedOpponentId, setSelectedOpponentId] = useState("");
	const [selectedOpponent, setSelectedOpponent] = useState(null);

	const [selectedSeason, setSelectedSeason] = useState(availableSeasons[0].name);
	const [selectedDivision, setSelectedDivision] = useState("Varsity");
	const [activeTab, setActiveTab] = useState("overview");

	const [loadedWrestlers, setLoadedWrestlers] = useState([]);
	const [loadedWrestlerEvents, setLoadedWrestlerEvents] = useState([]);
	const [expandedWrestlers, setExpandedWrestlers] = useState({});

	const toggleExpandWrestler = (wrestlerKey, event) => {
		if (event) event.stopPropagation();
		setExpandedWrestlers(prev => ({
			...prev,
			[wrestlerKey]: !prev[wrestlerKey]
		}));
	};

	const fetchOpponentData = (targetSchoolId, targetSeason) => {
		setIsSelectLoading(true);
		fetch(`/api/opponentreportselect?opponent=${targetSchoolId}&season=${targetSeason}`)
			.then(apiResponse => {
				if (apiResponse.ok) {
					return apiResponse.json();
				}
				throw new Error(apiResponse.statusText);
			})
			.then(responseData => {
				setLoadedWrestlers(responseData.wrestlers || []);
				setLoadedWrestlerEvents(responseData.wrestlerEvents || []);
				setActiveTab("overview");
				setIsSelectLoading(false);
				setIsLoading(false);
				setPageActive(true);
			})
			.catch(fetchError => {
				console.warn("Failed to load opponent report details:", fetchError);
				setIsSelectLoading(false);
				setIsLoading(false);
			});
	};

	useEffect(() => {
		fetch("/api/opponentreportload")
			.then(apiResponse => {
				if (apiResponse.ok) {
					return apiResponse.json();
				}
				throw new Error(apiResponse.statusText);
			})
			.then(responseData => {
				const schoolsList = responseData.schools || [];
				setAllSchools(schoolsList);

				const sortedGroups = [...new Set(schoolsList.map(school => (school.classification || "N/A") + "|" + (school.region || "N/A")))].map(schoolGroup => ({
						name: `${ schoolGroup.split("|")[0] } - ${ schoolGroup.split("|")[1] }`,
						classification: schoolGroup.split("|")[0],
						region: schoolGroup.split("|")[1],
						schools: schoolsList.filter(school => (school.classification || "N/A") + "|" + (school.region || "N/A") == schoolGroup)
							.sort((schoolA, schoolB) => schoolA.name > schoolB.name ? 1 : -1)
					}))
					.sort((groupA, groupB) => 
						(/\d/.test(groupB.classification?.[0]) - /\d/.test(groupA.classification?.[0])) ||
						(/\d/.test(groupA.classification?.[0]) ? 
							groupB.classification[0].localeCompare(groupA.classification[0])
							: (groupA.classification).localeCompare(groupB.classification)
						) ||
						(groupA.region || "").localeCompare(groupB.region || "", undefined, { numeric: true })
						)

				setOpponentGroups(sortedGroups);
				setLoggedInUser(responseData.loggedInUser);
				setIsLoading(false);
				setPageActive(true);
			})
			.catch(fetchError => {
				console.warn("Failed to load initial opponent data:", fetchError);
				setIsLoading(false);
			});
	}, []);

	let calculatedStartYear = new Date().getFullYear();
	if (selectedSeason && /^\d{2}-\d{2}$/.test(selectedSeason)) {
		calculatedStartYear = 2000 + parseInt(selectedSeason.split("-")[0], 10);
	} else {
		calculatedStartYear = currentMonth >= 8 ? currentYear : currentYear - 1;
	}

	const seasonStartDate = new Date(calculatedStartYear, 10, 1, 0, 0, 0); // Nov 1st
	const seasonEndDate = new Date(calculatedStartYear + 1, 2, 1, 23, 59, 59); // Mar 1st

	// Filter wrestler events strictly within season date bounds (11/1 to 3/1)
	const inSeasonWrestlerEvents = loadedWrestlerEvents.filter(eventItem => {
		const eventDate = parseDateValue(eventItem.date);
		return eventDate && eventDate >= seasonStartDate && eventDate <= seasonEndDate;
	});

	// Filter qualified wrestlers who wrestled at least one event/match in season using divisionConvert
	const qualifiedWrestlers = loadedWrestlers.filter(wrestlerItem => {
		return inSeasonWrestlerEvents.some(eventItem => {
			if (eventItem.wrestlerId !== wrestlerItem.id) return false;
			return eventMatchesDivision(eventItem, selectedDivision);
		});
	});

	// Events grouped for the opponent team in the season for selected division
	const eventsMap = {};
	inSeasonWrestlerEvents.forEach(eventItem => {
		const eventKey = `${new Date(eventItem.date).toLocaleDateString()}|${eventItem.name}`;
		if (!eventsMap[eventKey]) {
			eventsMap[eventKey] = {
				key: eventKey,
				name: eventItem.name,
				date: parseDateValue(eventItem.date),
				eventId: eventItem.id,
				sqlId: eventItem.sqlId,
				systemId: eventItem.systemId,
				wrestlerIds: new Set(),
				isFortMillPresent: eventItem.isFortMillPresent || false
			};
		}

		if (eventItem.systemId && !eventsMap[eventKey].systemId) {
			eventsMap[eventKey].systemId = eventItem.systemId;
		}

		if (eventItem.wrestlerId) {
			eventsMap[eventKey].wrestlerIds.add(eventItem.wrestlerId);
		}
		if (eventItem.isFortMillPresent) {
			eventsMap[eventKey].isFortMillPresent = true;
		}
	});

	const seasonEventsList = Object.values(eventsMap).sort((firstEvent, secondEvent) => secondEvent.date - firstEvent.date);

	// KPI calculations for Overview tab
	const totalEventsCount = seasonEventsList.length;
	const lastEventItem = seasonEventsList.length > 0 ? seasonEventsList[0] : null;
	const totalWrestlersCount = qualifiedWrestlers.length;

	// Top 10 Wrestlers by Rating
	const topWrestlersList = [...qualifiedWrestlers]
		.sort((firstWrestler, secondWrestler) => (secondWrestler.rating || 0) - (firstWrestler.rating || 0))
		.slice(0, 10)
		.map(wrestlerItem => {
			const wrestlerEventsList = inSeasonWrestlerEvents.filter(eventItem => eventItem.wrestlerId === wrestlerItem.id);
			const sortedWrestlerEvents = [...wrestlerEventsList].sort((eventA, eventB) => parseDateValue(eventB.date) - parseDateValue(eventA.date));

			const wrestledFortMill = wrestlerEventsList.some(eventItem => 
				(eventItem.matches || []).some(matchItem => matchItem.isVsFortMill || (matchItem.vsTeam && /fort mill/i.test(matchItem.vsTeam)))
			);

			let wrestlerLastEvent = null;
			if (sortedWrestlerEvents.length > 0) {
				wrestlerLastEvent = sortedWrestlerEvents[0];
			} else if (wrestlerItem.lastEvent) {
				wrestlerLastEvent = wrestlerItem.lastEvent;
			}

			const divisionEvents = sortedWrestlerEvents.filter(eventItem => eventMatchesDivision(eventItem, selectedDivision));
			let wrestlerWeightClass = null;
			for (const eventItem of divisionEvents) {
				wrestlerWeightClass = getEventWeightClass(eventItem);
				if (wrestlerWeightClass) break;
			}
			if (!wrestlerWeightClass) {
				for (const eventItem of sortedWrestlerEvents) {
					wrestlerWeightClass = getEventWeightClass(eventItem);
					if (wrestlerWeightClass) break;
				}
			}
			if (!wrestlerWeightClass) {
				wrestlerWeightClass = parseWeightClass(wrestlerItem.lastWeightClass);
			}

			return {
				...wrestlerItem,
				weightClass: wrestlerWeightClass,
				wrestledFortMill,
				lastEvent: wrestlerLastEvent
			};
		});

	// Weight Classes tab calculations
	const weightClassDataMap = {};
	standardWeightClasses.forEach(weightClassLabel => {
		weightClassDataMap[weightClassLabel] = {
			weightClass: weightClassLabel,
			wins: 0,
			losses: 0,
			wrestlerMap: {}
		};
	});

	inSeasonWrestlerEvents.forEach(eventItem => {
		const wrestlerItem = qualifiedWrestlers.find(wrestler => wrestler.id === eventItem.wrestlerId);
		if (!wrestlerItem) return;

		(eventItem.matches || []).forEach(matchItem => {
			const rawWeight = parseWeightClass(matchItem.weightClass)
				|| parseWeightClass(eventItem.weightClass)
				|| parseWeightClass(wrestlerItem.lastWeightClass);
			if (!rawWeight || !standardWeightClasses.includes(rawWeight)) return;

			const weightClassEntry = weightClassDataMap[rawWeight];
			if (!weightClassEntry.wrestlerMap[wrestlerItem.id]) {
				weightClassEntry.wrestlerMap[wrestlerItem.id] = {
					id: wrestlerItem.id,
					name: wrestlerItem.name,
					rating: wrestlerItem.rating || 0,
					grade: wrestlerItem.grade,
					wins: 0,
					losses: 0,
					eventsMap: {}
				};
			}

			const wrestlerStats = weightClassEntry.wrestlerMap[wrestlerItem.id];
			if (matchItem.isWinner) {
				wrestlerStats.wins += 1;
				weightClassEntry.wins += 1;
			} else {
				wrestlerStats.losses += 1;
				weightClassEntry.losses += 1;
			}

			if (eventItem.name) {
				const eventName = eventItem.name.trim();
				if (eventName && !wrestlerStats.eventsMap[eventName]) {
					wrestlerStats.eventsMap[eventName] = parseDateValue(eventItem.date);
				}
			}
		});
	});

	const weightClassCardsList = standardWeightClasses.map(weightClassLabel => {
		const classData = weightClassDataMap[weightClassLabel];
		const wrestlersInClass = Object.values(classData.wrestlerMap).map(wrestlerStats => {
			const sortedEvents = Object.entries(wrestlerStats.eventsMap || {})
				.sort((eventA, eventB) => (eventA[1] && eventB[1] ? eventB[1] - eventA[1] : 0))
				.map(entry => entry[0]);
			return {
				...wrestlerStats,
				events: sortedEvents
			};
		});
		const wrestlerCount = wrestlersInClass.length;
		const totalMatches = classData.wins + classData.losses;
		const winPercentage = totalMatches > 0 ? (classData.wins / totalMatches) * 100 : 0;

		let statusLabel = null;
		if (wrestlerCount > 0) {
			if (winPercentage > 75) {
				statusLabel = "Powerhouse";
			} else if (winPercentage >= 50) {
				statusLabel = "Stable";
			} else {
				statusLabel = "WIP";
			}
		}

		return {
			weightClass: weightClassLabel,
			wrestlerCount: wrestlerCount,
			wins: classData.wins,
			losses: classData.losses,
			totalMatches: totalMatches,
			winPercentage: winPercentage,
			statusLabel: statusLabel,
			wrestlers: wrestlersInClass.sort((firstWrestler, secondWrestler) => secondWrestler.rating - firstWrestler.rating)
		};
	});

	const powerhouseCount = weightClassCardsList.filter(cardItem => cardItem.statusLabel === "Powerhouse").length;
	const stableCount = weightClassCardsList.filter(cardItem => cardItem.statusLabel === "Stable").length;
	const wipCount = weightClassCardsList.filter(cardItem => cardItem.statusLabel === "WIP").length;

	return (
		<div className="page">
			<Nav loggedInUser={loggedInUser} />

			<div className="report-content-wrapper">
				{isLoading ? (
					<div className="pageLoading">
						<img src="/media/wrestlingloading.gif" alt="Loading..." />
					</div>
				) : !loggedInUser || !loggedInUser.privileges || (!loggedInUser.privileges.some(privilege => privilege.token === "teamManage" || privilege.name === "teamManage") && !loggedInUser.privileges.includes("teamManage")) ? (
					<div className="noAccess">
						<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 -960 960 960"><path d="M480-80q-83 0-156-31.5T197-197q-54-54-85.5-127T80-480q0-83 31.5-156T197-763q54-54 127-85.5T480-880q83 0 156 31.5T763-763q54 54 85.5 127T880-480q0 83-31.5 156T763-197q-54 54-127 85.5T480-80Zm0-80q54 0 104-17.5t92-50.5L228-676q-33 42-50.5 92T160-480q0 134 93 227t227 93Zm252-124q33-42 50.5-92T800-480q0-134-93-227t-227-93q-54 0-104 17.5T284-732l448 448Z"/></svg>
						<a>Unauthorized Access</a>
					</div>
				) : (
					<div>
						<div className={`opponentreport container ${pageActive ? "active" : ""}`}>
							<header>
								<h1>
									Opponent Overview
								</h1>
								{selectedOpponent && <h1 className="subTitle">{selectedOpponent.name}</h1>}
							</header>

							{/* Filters Row */}
							<div className="filters-header-row">
								<div className="filter-item-group">
									<span className="filter-item-label">Opponent:</span>
									<select
										value={selectedOpponentId}
										onChange={changeEvent => {
											const newOpponentId = changeEvent.target.value;
											setSelectedOpponentId(newOpponentId);
											const chosenSchool = allSchools.find(school => school.id === newOpponentId);
											setSelectedOpponent(chosenSchool || null);
											if (newOpponentId) {
												fetchOpponentData(newOpponentId, selectedSeason);
											}
										}}
										className="season-dropdown-select"
										aria-label="Filter Opponent"
									>
										<option value="">-- Select School --</option>
										{opponentGroups.map((groupItem, groupIndex) => (
											<optgroup key={`group-${groupIndex}`} label={groupItem.name}>
												{groupItem.schools.map((schoolItem, schoolIndex) => (
													<option key={`school-${schoolIndex}`} value={schoolItem.id}>{schoolItem.name}</option>
												))}
											</optgroup>
										))}
									</select>
								</div>

								<div className="filter-item-group">
									<span className="filter-item-label">Season:</span>
									<select
										value={selectedSeason}
										onChange={changeEvent => {
											const newSeason = changeEvent.target.value;
											setSelectedSeason(newSeason);
											if (selectedOpponentId) {
												fetchOpponentData(selectedOpponentId, newSeason);
											}
										}}
										className="season-dropdown-select"
										aria-label="Filter Season"
									>
										{availableSeasons.map(seasonItem => (
											<option key={seasonItem.name} value={seasonItem.name}>Season {seasonItem.name}</option>
										))}
									</select>
								</div>

								<div className="filter-item-group">
									<span className="filter-item-label">Division:</span>
									<select
										value={selectedDivision}
										onChange={changeEvent => setSelectedDivision(changeEvent.target.value)}
										className="season-dropdown-select"
										aria-label="Filter Division"
									>
										<option value="Varsity">Varsity</option>
										<option value="JV">JV</option>
										<option value="Girls">Girls</option>
										<option value="Middle School">Middle School</option>
									</select>
								</div>
							</div>

							{!selectedOpponentId ? (
								<div className="no-leaderboard-data select-prompt-card">
									Please select an opponent school from the dropdown to view the report.
								</div>
							) : isSelectLoading ? (
								<div className="select-loading-container">
									<img src="/media/wrestlingloading.gif" alt="Loading Opponent Data..." />
								</div>
							) : activeTab === "overview" ? (
								<>
									{/* Overview KPIs */}
									<div className="report-kpis-grid">
										<div className="report-kpi-card">
											<span className="kpi-label"># OF EVENTS</span>
											<span className="kpi-value-text Russo">{totalEventsCount}</span>
											<span className="kpi-sub-text">{selectedSeason} Season</span>
										</div>

										<div className="report-kpi-card">
											<span className="kpi-label">LAST EVENT</span>
											<span className="kpi-value-text Russo kpi-text-ellipsis">
												{lastEventItem ? lastEventItem.name : "N/A"}
											</span>
											<span className="kpi-sub-text">
												{lastEventItem && lastEventItem.date ? parseDateValue(lastEventItem.date).toLocaleDateString() : "No events"}
											</span>
										</div>

										<div className="report-kpi-card">
											<span className="kpi-label"># OF WRESTLERS</span>
											<span className="kpi-value-text Russo">{totalWrestlersCount}</span>
											<span className="kpi-sub-text">{selectedDivision} Division</span>
										</div>
									</div>

									{/* Top 10 Wrestlers Section */}
									<div className="report-matrix-section matrix-section-spacing">
										<h3 className="matrix-section-title">Top 10 Wrestlers (Rating)</h3>
										
										{/* Desktop Table View */}
										<div className="leaderboard-table-wrapper desktop-view-container">
											<table className="leaderboard-table">
												<thead>
													<tr>
														<th>#</th>
														<th className="tableHeaderLeftAlign">Wrestler Name</th>
														<th>Weight Class</th>
														<th>Rating</th>
														<th>Wrestled Fort Mill</th>
														<th className="tableHeaderLeftAlign">Last Event</th>
													</tr>
												</thead>
												<tbody>
													{topWrestlersList.length === 0 ? (
														<tr>
															<td colSpan="6" className="no-leaderboard-data">No qualified wrestlers found for this division & season.</td>
														</tr>
													) : (
														topWrestlersList.map((wrestlerItem, rankIndex) => (
															<tr key={`top-wrestler-${wrestlerItem.id || rankIndex}`}>
																<td>{rankIndex + 1}</td>
																<td className="wrestler-name-cell">
																	<a
																		href={`/portal/wrestlerreport.html?id=${wrestlerItem.id}`}
																		target="_blank"
																		rel="noopener noreferrer"
																		className="wrestler-link"
																	>
																		{wrestlerItem.name}
																	</a>
																	{ wrestlerItem.grade && String(wrestlerItem.grade).trim() ? (
																		<span className="wrestler-grade-badge">
																			{ wrestlerItem.grade }
																		</span>
																	) : null }
																</td>
																<td className="metric-cell">{wrestlerItem.weightClass ? `${wrestlerItem.weightClass} lbs` : "N/A"}</td>
																<td className="metric-cell">{wrestlerItem.rating ? Math.round(wrestlerItem.rating) : "N/A"}</td>
																<td>
																	{wrestlerItem.wrestledFortMill ? (
																		<span className="fort-mill-badge">vs Fort Mill</span>
																	) : (
																		<span className="fort-mill-badge none">No</span>
																	)}
																</td>
																<td className="tableHeaderLeftAlign">
																	{wrestlerItem.lastEvent ? (
																		<span>
																			{wrestlerItem.lastEvent.name || "Event"}{" "}
																			{wrestlerItem.lastEvent.date ? `(${parseDateValue(wrestlerItem.lastEvent.date).toLocaleDateString()})` : ""}
																		</span>
																	) : "N/A"}
																</td>
															</tr>
														))
													)}
												</tbody>
											</table>
										</div>

										{/* Mobile List View */}
										<div className="mobile-view-container">
											{topWrestlersList.map((wrestlerItem, rankIndex) => (
												<div key={`mobile-wrestler-${wrestlerItem.id || rankIndex}`} className="opponent-mobile-card">
													<div className="opponent-mobile-card-header">
														<div className="mobile-identity-group">
															<span className="rank-badge gold">{rankIndex + 1}</span>
															<a
																href={`/portal/wrestlerreport.html?id=${wrestlerItem.id}`}
																target="_blank"
																rel="noopener noreferrer"
																className="wrestler-link bold-wrestler-link"
															>
																{wrestlerItem.name}
															</a>
														</div>
														<span className="mobile-rating-badge">
															{wrestlerItem.weightClass ? `${wrestlerItem.weightClass} lbs · ` : ""}Rating: {wrestlerItem.rating ? Math.round(wrestlerItem.rating) : "N/A"}
														</span>
													</div>
													<div className="mobile-card-footer">
														<span>Last: {wrestlerItem.lastEvent?.name || "N/A"}</span>
														{wrestlerItem.wrestledFortMill ? (
															<span className="fort-mill-badge">vs Fort Mill</span>
														) : (
															<span className="fort-mill-badge none">No FM Match</span>
														)}
													</div>
												</div>
											))}
										</div>
									</div>

									{/* Events Section */}
									<div className="report-matrix-section">
										<h3 className="matrix-section-title">Season Events</h3>

										{/* Desktop Table View */}
										<div className="leaderboard-table-wrapper desktop-view-container">
											<table className="leaderboard-table">
												<thead>
													<tr>
														<th>Date</th>
														<th>Event Name</th>
														<th># Wrestlers</th>
														<th>Fort Mill Attended</th>
													</tr>
												</thead>
												<tbody>
													{seasonEventsList.length === 0 ? (
														<tr>
															<td colSpan="4" className="no-leaderboard-data">No season events recorded.</td>
														</tr>
													) : (
														seasonEventsList.map((eventItem, eventIndex) => (
															<tr key={`event-${eventIndex}`}>
																<td>{parseDateValue(eventItem.date).toLocaleDateString()}</td>
																<td className="wrestler-name-cell">
																	<a
																		href={`/portal/tournamentsummary.html?sqlid=${eventItem.sqlId}`}
																		className="wrestler-link"
																	>
																		{eventItem.name}
																	</a>
																	{eventItem.systemId ? (
																		<a
																			href={`https://www.flowrestling.org/nextgen/events/${eventItem.systemId}/information`}
																			target="_blank"
																			rel="noreferrer"
																			className="eventLink"
																			style={{ marginLeft: "10px" }}
																		>
																			VIEW ON FLO &rarr;
																		</a>
																	) : null}
																</td>
																<td>{eventItem.wrestlerIds.size}</td>
																<td>
																	{eventItem.isFortMillPresent ? (
																		<span className="fort-mill-badge">Fort Mill Present</span>
																	) : (
																		<span className="fort-mill-badge none">No</span>
																	)}
																</td>
															</tr>
														))
													)}
												</tbody>
											</table>
										</div>

										{/* Mobile List View */}
										<div className="mobile-view-container">
											{seasonEventsList.map((eventItem, eventIndex) => (
												<div key={`mobile-event-${eventIndex}`} className="opponent-mobile-card">
													<div className="opponent-mobile-card-header">
														<div style={{ display: "flex", flexDirection: "column", gap: "4px" }}>
															<a
																href={`/portal/tournamentsummary.html?sqlid=${eventItem.sqlId}`}
																className="wrestler-link bold-wrestler-link"
															>
																{eventItem.name}
															</a>
															{eventItem.systemId ? (
																<a
																	href={`https://www.flowrestling.org/nextgen/events/${eventItem.systemId}/information`}
																	target="_blank"
																	rel="noreferrer"
																	className="eventLink"
																>
																	VIEW ON FLO &rarr;
																</a>
															) : null}
														</div>
														<span className="mobile-subtext">
															{parseDateValue(eventItem.date).toLocaleDateString()}
														</span>
													</div>
													<div className="mobile-card-footer">
														<span>Wrestlers: {eventItem.wrestlerIds.size}</span>
														{eventItem.isFortMillPresent ? (
															<span className="fort-mill-badge">Fort Mill Present</span>
														) : (
															<span className="fort-mill-badge none">No FM</span>
														)}
													</div>
												</div>
											))}
										</div>
									</div>
								</>
							) : activeTab === "weight_classes" ? (
								<>
									{/* Weight Classes KPIs */}
									<div className="report-kpis-grid">
										<div className="report-kpi-card weight-class-kpi-card powerhouse">
											<span className="kpi-label">POWERHOUSE CLASSES</span>
											<span className="kpi-value-text Russo">{powerhouseCount}</span>
											<span className="kpi-sub-text stable-color">&gt; 75% Win Rate</span>
										</div>

										<div className="report-kpi-card weight-class-kpi-card average">
											<span className="kpi-label">STABLE CLASSES</span>
											<span className="kpi-value-text Russo">{stableCount}</span>
											<span className="kpi-sub-text" style={{ color: "#b06000" }}>50% - 75% Win Rate</span>
										</div>

										<div className="report-kpi-card weight-class-kpi-card wip">
											<span className="kpi-label">WIP CLASSES</span>
											<span className="kpi-value-text Russo">{wipCount}</span>
											<span className="kpi-sub-text volatile-color">&lt; 50% Win Rate</span>
										</div>
									</div>

									{/* Weight Class Cards Grid */}
									<div className="weight-matrix-section">
										<div className="section-header-row">
											<h3 className="matrix-section-title" style={{ marginBottom: 0, borderBottom: "none" }}>Weight Class Cards</h3>
											<div className="status-legend-bar">
												<span className="legend-chip powerhouse" title="> 75% Win Rate">Powerhouse (&gt;75%)</span>
												<span className="legend-chip stable" title="50% - 75% Win Rate">Stable (50-75%)</span>
												<span className="legend-chip wip" title="< 50% Win Rate">WIP (&lt;50%)</span>
											</div>
										</div>
										
										<div className="weight-class-cards-grid">
											{weightClassCardsList.map(cardItem => (
												<div key={`wc-card-${cardItem.weightClass}`} className="weight-class-card">
													<div className="wc-card-header">
														<span className="wc-title">
															{cardItem.weightClass} lbs
														</span>
														{cardItem.wrestlers.length > 0 && cardItem.statusLabel ? (
															<StatusBadgeWithTooltip
																statusLabel={cardItem.statusLabel}
																winPercentage={cardItem.winPercentage}
															/>
														) : null}
													</div>

													{cardItem.wrestlers.length > 0 ? (
														<div className="wc-card-subsummary">
															<span>Record: <strong>{cardItem.wins}-{cardItem.losses}</strong></span>
															<span>Win Rate: <strong>{cardItem.winPercentage.toFixed(1)}%</strong></span>
														</div>
													) : null}

													<div className="wc-wrestlers-list">
														{cardItem.wrestlers.length === 0 ? (
															<span className="wc-no-wrestlers">No wrestlers recorded</span>
														) : (
															cardItem.wrestlers.map((wrestlerItem, wrestlerIndex) => {
																const wrestlerKey = `${cardItem.weightClass}-${wrestlerItem.id}`;
																const isExpanded = !!expandedWrestlers[wrestlerKey];
																const allEvents = wrestlerItem.events || [];
																const visibleEvents = isExpanded ? allEvents : allEvents.slice(0, 3);
																const hiddenCount = allEvents.length - 3;

																return (
																	<div
																		key={`wc-wrestler-${wrestlerIndex}`}
																		onClick={() => window.open(`/portal/wrestlerreport.html?id=${wrestlerItem.id}`, "_blank")}
																		className="wc-wrestler-row"
																	>
																		<div className="wc-wrestler-info">
																			<span className="wc-wrestler-record">
																				{ wrestlerItem.grade }
																			</span>
																			<span className="wc-wrestler-name">
																				{wrestlerItem.name}
																			</span>
																			<span className="wc-wrestler-record">
																				Record: {wrestlerItem.wins}-{wrestlerItem.losses}
																			</span>
																			{allEvents.length > 0 && (
																				<div className="wc-wrestler-events-container">
																					<span className="wc-events-label">Events:</span>
																					{visibleEvents.map((eventName, eventIdx) => (
																						<span key={`ev-${eventIdx}`} className="wc-event-chip" title={eventName}>
																							{eventName}
																						</span>
																					))}
																					{!isExpanded && hiddenCount > 0 && (
																						<span
																							className="wc-event-chip more-badge"
																							onClick={(e) => toggleExpandWrestler(wrestlerKey, e)}
																						>
																							+{hiddenCount} more
																						</span>
																					)}
																					{isExpanded && hiddenCount > 0 && (
																						<span
																							className="wc-event-chip more-badge"
																							onClick={(e) => toggleExpandWrestler(wrestlerKey, e)}
																						>
																							show less
																						</span>
																					)}
																				</div>
																			)}
																		</div>
																		<span className="wc-wrestler-rating">
																			{wrestlerItem.rating ? Math.round(wrestlerItem.rating) : "N/A"}
																		</span>
																	</div>
																);
															})
														)}
													</div>
												</div>
											))}
										</div>
									</div>
								</>
							) : null}

						</div>

						{/* Sticky Bottom Navigation Bar */}
						<div className="bottomNav">
							<div 
								className={`navItem ${activeTab === "overview" ? "active" : ""}`}
								onClick={() => setActiveTab("overview")}
							>
								<svg width="20" height="20" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.2" strokeLinecap="round" strokeLinejoin="round">
									<rect x="3" y="3" width="18" height="18" rx="2" ry="2" />
									<line x1="9" y1="3" x2="9" y2="21" />
									<line x1="15" y1="3" x2="15" y2="21" />
									<line x1="3" y1="9" x2="21" y2="9" />
									<line x1="3" y1="15" x2="21" y2="15" />
								</svg>
								<span>Overview</span>
							</div>

							<div 
								className={`navItem ${activeTab === "weight_classes" ? "active" : ""}`}
								onClick={() => setActiveTab("weight_classes")}
							>
								<svg width="20" height="20" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.2" strokeLinecap="round" strokeLinejoin="round">
									<path d="M12 3v18M12 7l-8-2M12 7l8-2M4 5v4a4 4 0 0 0 8 0V5M20 5v4a4 4 0 0 1-8 0V5M4 19h16" />
								</svg>
								<span>Weight Classes</span>
							</div>
						</div>
						
					</div>
				)}
			</div>
		</div>
	);
};

ReactDOM.createRoot(document.getElementById("root") || document.createElement("div")).render(<OpponentReport />);
