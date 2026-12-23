import React, { useEffect, useRef, useState } from "react";
import ReactDOM from "react-dom/client";
import Nav from "./nav.jsx";
import ProbabilityChart from "./include/ProbabilityChart.jsx";
import "./include/index.css";
import "./include/opponentmatch.css";

const standardWeightClasses = ["106", "113", "120", "126", "132", "138", "144", "150", "157", "165", "175", "190", "215", "285"];

const parseWeightClass = (rawWeight) => {
	if (!rawWeight) return null;
	const trimmedWeight = rawWeight.toString().trim();
	if (!trimmedWeight) return null;
	if (/\b(?:hwt|hvwt|heavy\s*weight)\b/i.test(trimmedWeight)) return "285";
	const standardMatch = trimmedWeight.match(/(?:^|\D)(106|113|120|126|132|138|144|150|157|165|175|190|215|285)(?:\D|$)/);
	if (standardMatch) return standardMatch[1];
	const numericMatch = trimmedWeight.match(/\d{2,3}/);
	return numericMatch ? numericMatch[0] : null;
};

const getEventWeightClass = (wrestlerEvent) => {
	if (!wrestlerEvent) return null;
	const directWeight = parseWeightClass(wrestlerEvent.weightClass);
	if (directWeight) return directWeight;
	for (const matchRecord of (wrestlerEvent.matches || [])) {
		const matchWeight = parseWeightClass(matchRecord.weightClass);
		if (matchWeight) return matchWeight;
	}
	return null;
};

const matchesDivision = (rawDivision, targetDivision) => {
	if (!rawDivision) return false;
	const cleanedDivision = rawDivision.trim();
	if (targetDivision === "Varsity") {
		return /(varsity|hs|high school)/i.test(cleanedDivision) && !/jv|junior|ms|middle|girls/i.test(cleanedDivision);
	}
	if (targetDivision === "JV") {
		return /(jv|junior varsity)/i.test(cleanedDivision);
	}
	if (targetDivision === "Girls") {
		return /(girls|women)/i.test(cleanedDivision);
	}
	if (targetDivision === "Middle School") {
		return /(ms|middle school|junior high)/i.test(cleanedDivision);
	}
	return cleanedDivision.toLowerCase() === targetDivision.toLowerCase();
};

const eventMatchesDivision = (wrestlerEvent, targetDivision) => {
	const eventDivision = wrestlerEvent.divisionConvert || wrestlerEvent.division;
	if (eventDivision && matchesDivision(eventDivision, targetDivision)) return true;
	return (wrestlerEvent.matches || []).some(matchRecord => {
		const matchDivision = matchRecord.divisionConvert || wrestlerEvent.divisionConvert || matchRecord.division;
		return matchDivision && matchesDivision(matchDivision, targetDivision);
	});
};

const buildQualifiedWrestlers = (wrestlers, wrestlerEvents, seasonStart, seasonEnd, targetDivision) => {
	const inSeasonEvents = (wrestlerEvents || []).filter(wrestlerEvent => {
		if (!wrestlerEvent.date) return false;
		const eventDate = new Date(wrestlerEvent.date);
		return eventDate >= seasonStart && eventDate <= seasonEnd;
	});

	return (wrestlers || [])
		.filter(wrestler => inSeasonEvents.some(wrestlerEvent =>
			wrestlerEvent.wrestlerId === wrestler.id && eventMatchesDivision(wrestlerEvent, targetDivision)
		))
		.map(wrestler => {
			const sortedEvents = inSeasonEvents
				.filter(wrestlerEvent => wrestlerEvent.wrestlerId === wrestler.id)
				.sort((firstEvent, secondEvent) => new Date(secondEvent.date) - new Date(firstEvent.date));
			const divisionEvents = sortedEvents.filter(wrestlerEvent => eventMatchesDivision(wrestlerEvent, targetDivision));

			let resolvedWeightClass = null;
			for (const wrestlerEvent of divisionEvents) {
				resolvedWeightClass = getEventWeightClass(wrestlerEvent);
				if (resolvedWeightClass) break;
			}
			if (!resolvedWeightClass) {
				for (const wrestlerEvent of sortedEvents) {
					resolvedWeightClass = getEventWeightClass(wrestlerEvent);
					if (resolvedWeightClass) break;
				}
			}
			if (!resolvedWeightClass) {
				resolvedWeightClass = parseWeightClass(wrestler.lastWeightClass);
			}

			return {
				id: wrestler.id,
				name: wrestler.name,
				grade: wrestler.grade,
				rating: Number(wrestler.rating) || 0,
				deviation: Number(wrestler.deviation) || 0,
				weightClass: resolvedWeightClass
			};
		})
		.filter(wrestler => standardWeightClasses.includes(wrestler.weightClass));
};

const predictMatchOutcomePoints = (homeWrestler, opponentWrestler, weightClassPosition, orderedWeightClasses) => {
	if (!homeWrestler && !opponentWrestler) {
		return 0;
	}
	if (!opponentWrestler) {
		return 6;
	}
	if (!homeWrestler) {
		return -6;
	}

	const homePosition = orderedWeightClasses.findIndex(weightClass => weightClass === homeWrestler.weightClass);
	const opponentPosition = orderedWeightClasses.findIndex(weightClass => weightClass === opponentWrestler.weightClass);

	let impactedHomeRating = homeWrestler.rating;
	if (homePosition !== -1 && homePosition !== weightClassPosition) {
		const bumpAmount = Math.abs(homePosition - weightClassPosition);
		impactedHomeRating -= 75 * bumpAmount;
	}

	let impactedOpponentRating = opponentWrestler.rating;
	if (opponentPosition !== -1 && opponentPosition !== weightClassPosition) {
		const bumpAmount = Math.abs(opponentPosition - weightClassPosition);
		impactedOpponentRating -= 75 * bumpAmount;
	}

	const ratingDifference = impactedHomeRating - impactedOpponentRating;
	const combinedDeviation = Math.sqrt(
		homeWrestler.deviation * homeWrestler.deviation +
		opponentWrestler.deviation * opponentWrestler.deviation
	);

	const scaledDifference = ratingDifference / 150;
	let winProbability = 1 / (1 + Math.exp(-scaledDifference));

	if (combinedDeviation > 120) {
		const uncertaintyFactor = Math.min(1, (combinedDeviation - 120) / 100);
		winProbability = winProbability * (1 - uncertaintyFactor * 0.3) + 0.5 * (uncertaintyFactor * 0.3);
	}

	if (winProbability > 0.95) {
		if (ratingDifference > 250) return 6;
		return 5;
	}
	if (winProbability > 0.8) {
		if (ratingDifference > 150) return 4;
		return 3;
	}
	if (winProbability > 0.51) {
		return 3;
	}
	if (winProbability > 0.4) {
		return -3;
	}
	if (winProbability < 0.05) {
		if (ratingDifference < -250) return -6;
		return -5;
	}
	if (winProbability < 0.2) {
		if (ratingDifference < -150) return -4;
		return -3;
	}
	return -3;
};

const buildInitialLineup = (homeWrestlers, opponentWrestlers, orderedWeightClasses) => {
	return orderedWeightClasses.map((weightClass, weightClassPosition) => {
		const homeWrestler = homeWrestlers
			.filter(wrestler => wrestler.weightClass === weightClass)
			.sort((firstWrestler, secondWrestler) => secondWrestler.rating - firstWrestler.rating)[0] || null;
		const opponentWrestler = opponentWrestlers
			.filter(wrestler => wrestler.weightClass === weightClass)
			.sort((firstWrestler, secondWrestler) => secondWrestler.rating - firstWrestler.rating)[0] || null;

		return {
			weightClass: weightClass,
			weightClassPosition: weightClassPosition,
			isStaticTeam: false,
			team: homeWrestler,
			teamScore: 0,
			isStaticOpponent: false,
			opponent: opponentWrestler,
			opponentScore: 0,
			prediction: predictMatchOutcomePoints(homeWrestler, opponentWrestler, weightClassPosition, orderedWeightClasses)
		};
	});
};

const calculateLineupStats = (currentLineup) => {
	return currentLineup.reduce((totals, matchItem) => ({
		teamWins: totals.teamWins + (
			matchItem.teamScore > 0 ? 1
				: matchItem.opponentScore > 0 ? 0
				: matchItem.prediction > 0 ? 1
				: 0
		),
		teamLosses: totals.teamLosses + (
			matchItem.teamScore > 0 ? 0
				: matchItem.opponentScore > 0 ? 1
				: matchItem.prediction < 0 ? 1
				: 0
		),
		teamScore: totals.teamScore + Number(matchItem.teamScore || 0),
		teamScorePredicted: totals.teamScorePredicted + (matchItem.prediction > 0 ? matchItem.prediction : 0),
		opponentWins: totals.opponentWins + (
			matchItem.teamScore > 0 ? 0
				: matchItem.opponentScore > 0 ? 1
				: matchItem.prediction < 0 ? 1
				: 0
		),
		opponentLosses: totals.opponentLosses + (
			matchItem.teamScore > 0 ? 1
				: matchItem.opponentScore > 0 ? 0
				: matchItem.prediction > 0 ? 1
				: 0
		),
		opponentScore: totals.opponentScore + Number(matchItem.opponentScore || 0),
		opponentScorePredicted: totals.opponentScorePredicted + (matchItem.prediction < 0 ? matchItem.prediction * -1 : 0)
	}), {
		teamWins: 0,
		teamLosses: 0,
		teamScore: 0,
		teamScorePredicted: 0,
		opponentWins: 0,
		opponentLosses: 0,
		opponentScore: 0,
		opponentScorePredicted: 0
	});
};

const rotateFromIndex = (items, startIndex) => {
	if (startIndex <= 0 || startIndex >= items.length) {
		return [...items];
	}
	return [...items.slice(startIndex), ...items.slice(0, startIndex)];
};

const getTeamInitials = (teamName) => {
	if (!teamName) return "";
	return teamName
		.split(/\s+/)
		.filter(Boolean)
		.map(word => word.charAt(0))
		.join("")
		.toUpperCase()
		.slice(0, 3);
};

const OpponentMatch = () => {
	const today = new Date();
	const currentCalendarYear = today.getFullYear();
	const seasonStartYear = today.getMonth() >= 8 ? currentCalendarYear : currentCalendarYear - 1;
	const seasonStart = new Date(seasonStartYear, 10, 1, 0, 0, 0);
	const seasonEnd = new Date(seasonStartYear + 1, 2, 1, 23, 59, 59);

	const [pageActive, setPageActive] = useState(false);
	const [isLoading, setIsLoading] = useState(true);
	const [isOpponentLoading, setIsOpponentLoading] = useState(false);
	const [loggedInUser, setLoggedInUser] = useState(null);

	const [weightClassNames, setWeightClassNames] = useState(standardWeightClasses);
	const [startingWeightIndex, setStartingWeightIndex] = useState(0);
	const [startingWeight, setStartingWeight] = useState("106");

	const [allTeamWrestlers, setAllTeamWrestlers] = useState([]);
	const [teamWrestlers, setTeamWrestlers] = useState([]);

	const [schools, setSchools] = useState([]);
	const [opponentGroups, setOpponentGroups] = useState([]);
	const [selectedOpponentId, setSelectedOpponentId] = useState("");
	const [selectedOpponent, setSelectedOpponent] = useState(null);

	const [allOpponentWrestlers, setAllOpponentWrestlers] = useState([]);
	const [opponentWrestlers, setOpponentWrestlers] = useState([]);
	const [opponentEvents, setOpponentEvents] = useState([]);
	const [selectedEventLineup, setSelectedEventLineup] = useState("");

	const [savedLineups, setSavedLineups] = useState([]);
	const [selectedLineup, setSelectedLineup] = useState("");
	const [saveName, setSaveName] = useState("");
	const [saveStatus, setSaveStatus] = useState(null);
	const [isSaving, setIsSaving] = useState(false);

	const [lineup, setLineup] = useState([]);
	const [eventDetails, setEventDetails] = useState({
		teamWins: 0,
		teamLosses: 0,
		teamScore: 0,
		teamScorePredicted: 0,
		opponentWins: 0,
		opponentLosses: 0,
		opponentScore: 0,
		opponentScorePredicted: 0
	});

	const [viewPlayer, setViewPlayer] = useState(null);
	const [isCompactViewport, setIsCompactViewport] = useState(false);
	const dialogRef = useRef(null);
	const saveStatusTimerRef = useRef(null);

	useEffect(() => {
		const checkViewport = () => {
			setIsCompactViewport(window.innerWidth <= 768);
		};
		checkViewport();
		window.addEventListener("resize", checkViewport);
		return () => window.removeEventListener("resize", checkViewport);
	}, []);

	useEffect(() => {
		fetch("/api/opponentmatchload")
			.then(response => {
				if (response.ok) {
					return response.json();
				}
				throw Error(response.statusText);
			})
			.then(payload => {
				const loadedTeam = payload.team || [];
				const loadedTeamEvents = payload.teamEvents || [];
				const qualifiedTeam = buildQualifiedWrestlers(loadedTeam, loadedTeamEvents, seasonStart, seasonEnd, "Varsity");
				const loadedSchools = payload.schools || [];

				const sortedGroups = [...new Set(loadedSchools.map(school => `${school.classification || "N/A"}|${school.region || "N/A"}`))]
					.map(schoolGroup => {
						const [classification, region] = schoolGroup.split("|");
						return {
							name: `${classification} - ${region}`,
							classification: classification,
							region: region,
							schools: loadedSchools
								.filter(school => `${school.classification || "N/A"}|${school.region || "N/A"}` === schoolGroup)
								.sort((firstSchool, secondSchool) => (firstSchool.name > secondSchool.name ? 1 : -1))
						};
					})
					.sort((firstGroup, secondGroup) =>
						(/\d/.test(secondGroup.classification?.[0]) - /\d/.test(firstGroup.classification?.[0])) ||
						(/\d/.test(firstGroup.classification?.[0])
							? secondGroup.classification[0].localeCompare(firstGroup.classification[0])
							: firstGroup.classification.localeCompare(secondGroup.classification)
						) ||
						(firstGroup.region || "").localeCompare(secondGroup.region || "", undefined, { numeric: true })
					);

				setAllTeamWrestlers(loadedTeam);
				setTeamWrestlers(qualifiedTeam);
				setSchools(loadedSchools);
				setOpponentGroups(sortedGroups);
				setLoggedInUser(payload.loggedInUser);
				setPageActive(true);
				setIsLoading(false);
			})
			.catch(error => {
				console.warn(error);
				setIsLoading(false);
			});
	}, []);

	useEffect(() => {
		const dialogNode = dialogRef.current;
		if (!dialogNode) return;

		if (viewPlayer && !dialogNode.open) {
			dialogNode.showModal();
		} else if (!viewPlayer && dialogNode.open) {
			dialogNode.close();
		}
	}, [viewPlayer]);

	useEffect(() => {
		const dialogNode = dialogRef.current;
		if (!dialogNode) return;

		const handleNativeClose = () => {
			dialogNode.returnValue = "";
			setViewPlayer(null);
		};

		let pressedOutside = false;
		const isPointerOutside = (pointerEvent) => {
			const bounds = dialogNode.getBoundingClientRect();
			return (
				pointerEvent.clientX < bounds.left ||
				pointerEvent.clientX > bounds.right ||
				pointerEvent.clientY < bounds.top ||
				pointerEvent.clientY > bounds.bottom
			);
		};

		const handlePointerDown = (pointerEvent) => {
			pressedOutside = isPointerOutside(pointerEvent);
		};

		const handlePointerUp = (pointerEvent) => {
			if (pressedOutside && isPointerOutside(pointerEvent) && dialogNode.open) {
				dialogNode.close();
			}
			pressedOutside = false;
		};

		dialogNode.addEventListener("close", handleNativeClose);
		if (!("closedBy" in HTMLDialogElement.prototype)) {
			dialogNode.addEventListener("pointerdown", handlePointerDown);
			dialogNode.addEventListener("pointerup", handlePointerUp);
		}

		return () => {
			dialogNode.removeEventListener("close", handleNativeClose);
			if (!("closedBy" in HTMLDialogElement.prototype)) {
				dialogNode.removeEventListener("pointerdown", handlePointerDown);
				dialogNode.removeEventListener("pointerup", handlePointerUp);
			}
		};
	}, [isLoading, loggedInUser]);

	useEffect(() => {
		return () => {
			if (saveStatusTimerRef.current) {
				clearTimeout(saveStatusTimerRef.current);
			}
		};
	}, []);

	const showSaveStatus = (tone, message) => {
		if (saveStatusTimerRef.current) {
			clearTimeout(saveStatusTimerRef.current);
		}
		setSaveStatus({ tone: tone, message: message });
		saveStatusTimerRef.current = setTimeout(() => {
			setSaveStatus(null);
		}, 2600);
	};

	const selectOpponent = (opponentId) => {
		if (!opponentId) {
			setSelectedOpponentId("");
			setSelectedOpponent(null);
			setAllOpponentWrestlers([]);
			setOpponentWrestlers([]);
			setOpponentEvents([]);
			setSavedLineups([]);
			setSelectedLineup("");
			setSaveName("");
			setSelectedEventLineup("");
			setLineup([]);
			return;
		}

		const chosenOpponent = schools.find(school => school.id === opponentId) || null;
		setSelectedOpponentId(opponentId);
		setSelectedOpponent(chosenOpponent);
		setIsOpponentLoading(true);
		setSaveStatus(null);

		fetch(`/api/opponentmatchselect?opponent=${opponentId}`)
			.then(response => {
				if (response.ok) {
					return response.json();
				}
				throw Error(response.statusText);
			})
			.then(payload => {
				const loadedWrestlers = payload.wrestlers || [];
				const loadedEvents = payload.wrestlerEvents || [];
				const qualifiedOpponent = buildQualifiedWrestlers(loadedWrestlers, loadedEvents, seasonStart, seasonEnd, "Varsity");

				const inSeasonEvents = loadedEvents.filter(wrestlerEvent => {
					if (!wrestlerEvent.date) return false;
					const eventDate = new Date(wrestlerEvent.date);
					return eventDate >= seasonStart && eventDate <= seasonEnd && eventMatchesDivision(wrestlerEvent, "Varsity");
				});

				const eventsByKey = {};
				inSeasonEvents.forEach(wrestlerEvent => {
					const eventDate = new Date(wrestlerEvent.date);
					const eventKey = `${eventDate.toLocaleDateString()}|${wrestlerEvent.name}`;
					const eventWeight = getEventWeightClass(wrestlerEvent);
					if (!eventWeight || !standardWeightClasses.includes(eventWeight)) return;
					if (!qualifiedOpponent.some(wrestler => wrestler.id === wrestlerEvent.wrestlerId)) return;

					if (!eventsByKey[eventKey]) {
						eventsByKey[eventKey] = {
							key: eventKey,
							name: wrestlerEvent.name,
							date: eventDate,
							wrestlers: []
						};
					}

					if (!eventsByKey[eventKey].wrestlers.some(entry => entry.id === wrestlerEvent.wrestlerId)) {
						eventsByKey[eventKey].wrestlers.push({
							id: wrestlerEvent.wrestlerId,
							weightClass: eventWeight
						});
					}
				});

				const sortedEvents = Object.values(eventsByKey)
					.sort((firstEvent, secondEvent) => secondEvent.date - firstEvent.date);

				const initialLineup = buildInitialLineup(teamWrestlers, qualifiedOpponent, standardWeightClasses);
				const initialStats = calculateLineupStats(initialLineup);

				if (loggedInUser && loggedInUser.session && loggedInUser.session.matchSave) {
					setSavedLineups(
						loggedInUser.session.matchSave
							.filter(savedMatch => savedMatch.opponentId == opponentId)
							.map(savedMatch => ({ ...savedMatch, id: savedMatch["_id"] }))
					);
				} else {
					setSavedLineups([]);
				}

				setAllOpponentWrestlers(loadedWrestlers);
				setOpponentWrestlers(qualifiedOpponent);
				setOpponentEvents(sortedEvents);
				setWeightClassNames(standardWeightClasses);
				setStartingWeightIndex(0);
				setStartingWeight("106");
				setLineup(initialLineup);
				setEventDetails(initialStats);
				setSelectedLineup("");
				setSaveName("");
				setSelectedEventLineup("");
				setIsOpponentLoading(false);
			})
			.catch(error => {
				console.warn(error);
				setIsOpponentLoading(false);
			});
	};

	const selectEventLineup = (eventKey) => {
		let nextLineup;
		if (eventKey) {
			const selectedEvent = opponentEvents.find(opponentEvent => opponentEvent.key === eventKey);
			nextLineup = lineup.map((lineupMatch, matchPosition) => {
				const eventEntry = selectedEvent
					? selectedEvent.wrestlers.find(entry => entry.weightClass === lineupMatch.weightClass)
					: null;
				const opponentWrestler = eventEntry
					? opponentWrestlers.find(wrestler => wrestler.id === eventEntry.id) || null
					: null;

				return {
					...lineupMatch,
					weightClassPosition: matchPosition,
					teamScore: 0,
					isStaticOpponent: true,
					opponent: opponentWrestler,
					opponentScore: 0,
					prediction: predictMatchOutcomePoints(lineupMatch.team, opponentWrestler, matchPosition, weightClassNames)
				};
			});
		} else {
			nextLineup = buildInitialLineup(teamWrestlers, opponentWrestlers, weightClassNames);
		}

		setLineup(nextLineup);
		setEventDetails(calculateLineupStats(nextLineup));
		setSelectedLineup("");
		setSaveName("");
		setSelectedEventLineup(eventKey);
	};

	const changeSavedLineup = (lineupId) => {
		if (lineupId) {
			const loadedLineup = savedLineups.find(savedMatch => savedMatch.id == lineupId);
			if (!loadedLineup) return;

			const nextStartIndex = Math.max(0, standardWeightClasses.indexOf(loadedLineup.startingWeightClass));
			const nextWeightClasses = rotateFromIndex(standardWeightClasses, nextStartIndex);

			const resolveWrestler = (wrestlerId, qualifiedPool, fullPool) => {
				if (!wrestlerId) return null;
				const qualifiedMatch = qualifiedPool.find(wrestler => wrestler.id === wrestlerId);
				if (qualifiedMatch) return qualifiedMatch;
				const fallbackMatch = fullPool.find(wrestler => wrestler.id === wrestlerId);
				if (!fallbackMatch) return null;
				return {
					id: fallbackMatch.id,
					name: fallbackMatch.name,
					grade: fallbackMatch.grade,
					rating: Number(fallbackMatch.rating) || 0,
					deviation: Number(fallbackMatch.deviation) || 0,
					weightClass: parseWeightClass(fallbackMatch.lastWeightClass)
				};
			};

			const restoredLineup = nextWeightClasses.map((weightClass, matchPosition) => {
				const savedSlot = (loadedLineup.lineup || []).find(entry => entry.weightClass === weightClass);
				const teamWrestler = savedSlot ? resolveWrestler(savedSlot.teamWrestlerId, teamWrestlers, allTeamWrestlers) : null;
				const opponentWrestler = savedSlot ? resolveWrestler(savedSlot.opponentWrestlerId, opponentWrestlers, allOpponentWrestlers) : null;

				return {
					weightClass: weightClass,
					weightClassPosition: matchPosition,
					isStaticTeam: Boolean(savedSlot && savedSlot.isStaticTeam && teamWrestler),
					team: teamWrestler,
					teamScore: savedSlot ? Number(savedSlot.teamScore || 0) : 0,
					isStaticOpponent: Boolean(savedSlot && savedSlot.isStaticOpponent && opponentWrestler),
					opponent: opponentWrestler,
					opponentScore: savedSlot ? Number(savedSlot.opponentScore || 0) : 0,
					prediction: predictMatchOutcomePoints(teamWrestler, opponentWrestler, matchPosition, nextWeightClasses)
				};
			});

			setWeightClassNames(nextWeightClasses);
			setStartingWeightIndex(nextStartIndex);
			setStartingWeight(loadedLineup.startingWeightClass || "106");
			setLineup(restoredLineup);
			setEventDetails(calculateLineupStats(restoredLineup));
			setSelectedLineup(lineupId);
			setSaveName(loadedLineup.name || "");
			setSelectedEventLineup("");
		} else {
			const resetLineup = buildInitialLineup(teamWrestlers, opponentWrestlers, standardWeightClasses);
			setWeightClassNames(standardWeightClasses);
			setStartingWeightIndex(0);
			setStartingWeight("106");
			setLineup(resetLineup);
			setEventDetails(calculateLineupStats(resetLineup));
			setSelectedLineup("");
			setSaveName("");
			setSelectedEventLineup("");
		}
	};

	const changeScore = (side, targetWeightClass, rawScore) => {
		const numericScore = Number(rawScore) || 0;
		const scoredLineup = lineup.map(lineupMatch => {
			if (lineupMatch.weightClass !== targetWeightClass) {
				return lineupMatch;
			}
			return {
				...lineupMatch,
				teamScore: side === "team" ? numericScore : 0,
				opponentScore: side === "opponent" ? numericScore : 0
			};
		});

		setLineup(scoredLineup);
		setEventDetails(calculateLineupStats(scoredLineup));
	};

	const updateStartingWeightIndex = (nextStartIndex) => {
		const parsedStartIndex = Number(nextStartIndex);
		const nextWeightClass = standardWeightClasses[parsedStartIndex];
		const currentPosition = weightClassNames.indexOf(nextWeightClass);
		const rotatedWeightClasses = rotateFromIndex(weightClassNames, currentPosition);
		const rotatedLineup = rotateFromIndex(lineup, currentPosition).map((matchItem, matchPosition) => ({
			...matchItem,
			weightClassPosition: matchPosition,
			prediction: predictMatchOutcomePoints(matchItem.team, matchItem.opponent, matchPosition, rotatedWeightClasses)
		}));

		setWeightClassNames(rotatedWeightClasses);
		setLineup(rotatedLineup);
		setEventDetails(calculateLineupStats(rotatedLineup));
		setStartingWeight(nextWeightClass);
		setStartingWeightIndex(parsedStartIndex);
	};

	const selectViewPlayer = (side, targetMatch) => {
		const originalMatchPosition = standardWeightClasses.indexOf(targetMatch.weightClass);
		const candidatePool = side === "team" ? teamWrestlers : opponentWrestlers;

		const enrichedCandidates = candidatePool.map(wrestler => ({
			...wrestler,
			standardPosition: standardWeightClasses.indexOf(wrestler.weightClass)
		}));

		const topPicks = enrichedCandidates
			.filter(wrestler => Math.abs(wrestler.standardPosition - originalMatchPosition) <= 1)
			.sort((firstWrestler, secondWrestler) => secondWrestler.rating - firstWrestler.rating);

		const alternatePicks = enrichedCandidates
			.filter(wrestler => Math.abs(wrestler.standardPosition - originalMatchPosition) > 1)
			.sort((firstWrestler, secondWrestler) =>
				firstWrestler.standardPosition !== secondWrestler.standardPosition
					? firstWrestler.standardPosition - secondWrestler.standardPosition
					: secondWrestler.rating - firstWrestler.rating
			);

		setViewPlayer({
			side: side,
			teamLabel: side === "team" ? "Fort Mill" : (selectedOpponent ? selectedOpponent.name : "Opponent"),
			match: targetMatch,
			topPicks: topPicks,
			alternatePicks: alternatePicks
		});
	};

	const selectAlternate = (side, targetMatch, wrestlerId) => {
		const candidatePool = side === "team" ? teamWrestlers : opponentWrestlers;
		const chosenWrestler = wrestlerId
			? candidatePool.find(wrestler => wrestler.id === wrestlerId) || null
			: null;

		const updatedLineup = lineup.map((lineupMatch, matchPosition) => {
			let nextTeam = lineupMatch.team;
			let nextStaticTeam = lineupMatch.isStaticTeam;
			let nextOpponent = lineupMatch.opponent;
			let nextStaticOpponent = lineupMatch.isStaticOpponent;

			if (side === "team") {
				if (lineupMatch.weightClass === targetMatch.weightClass) {
					nextTeam = chosenWrestler;
					nextStaticTeam = true;
				} else if (chosenWrestler && lineupMatch.team && lineupMatch.team.id === chosenWrestler.id) {
					nextTeam = null;
					nextStaticTeam = true;
				}
			} else {
				if (lineupMatch.weightClass === targetMatch.weightClass) {
					nextOpponent = chosenWrestler;
					nextStaticOpponent = true;
				} else if (chosenWrestler && lineupMatch.opponent && lineupMatch.opponent.id === chosenWrestler.id) {
					nextOpponent = null;
					nextStaticOpponent = true;
				}
			}

			return {
				...lineupMatch,
				team: nextTeam,
				isStaticTeam: nextStaticTeam,
				opponent: nextOpponent,
				isStaticOpponent: nextStaticOpponent,
				weightClassPosition: matchPosition,
				prediction: predictMatchOutcomePoints(nextTeam, nextOpponent, matchPosition, weightClassNames)
			};
		});

		setLineup(updatedLineup);
		setEventDetails(calculateLineupStats(updatedLineup));
		setViewPlayer(null);
	};

	const saveLineup = (saveMode) => {
		if (!selectedOpponent) return;
		if ((saveMode === "save" || saveMode === "copy") && !saveName.trim()) return;

		const payloadLineup = saveMode === "delete"
			? null
			: lineup.map(lineupMatch => ({
				weightClass: lineupMatch.weightClass,
				isStaticTeam: lineupMatch.isStaticTeam,
				teamWrestlerId: lineupMatch.team ? lineupMatch.team.id : null,
				teamScore: lineupMatch.teamScore,
				isStaticOpponent: lineupMatch.isStaticOpponent,
				opponentWrestlerId: lineupMatch.opponent ? lineupMatch.opponent.id : null,
				opponentScore: lineupMatch.opponentScore
			}));

		const existingIds = savedLineups.map(savedMatch => savedMatch.id);
		const requestSaveId = saveMode === "copy" ? null : (selectedLineup || null);

		setIsSaving(true);

		fetch("/api/opponentmatchsavelineup", {
			method: "post",
			headers: { "Content-Type": "application/json" },
			body: JSON.stringify({
				saveid: requestSaveId,
				savename: saveName.trim(),
				opponentid: selectedOpponent.id,
				startingweightclass: startingWeight,
				lineup: payloadLineup
			})
		})
			.then(response => {
				if (response.ok) {
					return response.json();
				}
				throw Error(response.statusText);
			})
			.then(payload => {
				const allSavedMatches = payload.savedMatches || [];
				const opponentSavedMatches = allSavedMatches
					.filter(savedMatch => savedMatch.opponentId == selectedOpponent.id)
					.map(savedMatch => ({ ...savedMatch, id: savedMatch["_id"] }));

				setSavedLineups(opponentSavedMatches);
				setLoggedInUser(previousUser => {
					if (!previousUser) return previousUser;
					return {
						...previousUser,
						session: {
							...(previousUser.session || {}),
							matchSave: allSavedMatches
						}
					};
				});

				if (saveMode === "delete") {
					const resetLineup = buildInitialLineup(teamWrestlers, opponentWrestlers, standardWeightClasses);
					setSelectedLineup("");
					setSaveName("");
					setStartingWeight("106");
					setStartingWeightIndex(0);
					setWeightClassNames(standardWeightClasses);
					setLineup(resetLineup);
					setEventDetails(calculateLineupStats(resetLineup));
					showSaveStatus("success", "Lineup deleted.");
				} else if (saveMode === "copy" || !selectedLineup) {
					const addedMatch = opponentSavedMatches.find(savedMatch => !existingIds.includes(savedMatch.id));
					if (addedMatch) {
						setSelectedLineup(addedMatch.id);
					}
					showSaveStatus("success", `Saved "${saveName.trim()}".`);
				} else {
					showSaveStatus("success", `Updated "${saveName.trim()}".`);
				}

				setIsSaving(false);
			})
			.catch(error => {
				console.warn(error);
				showSaveStatus("error", "Unable to save lineup. Please try again.");
				setIsSaving(false);
			});
	};

	const hasTeamManageAccess = Boolean(
		loggedInUser &&
		loggedInUser.privileges &&
		(loggedInUser.privileges.some(privilege => privilege.token === "teamManage" || privilege.name === "teamManage") ||
			loggedInUser.privileges.includes("teamManage"))
	);

	// Compute cumulative chart series inline for the Score Progression SVG
	let cumulativeTeamScore = 0;
	let cumulativeOpponentScore = 0;
	let cumulativeTeamPredicted = 0;
	let cumulativeOpponentPredicted = 0;
	let lastScoredIndex = -1;

	const progressionPoints = lineup.map((matchItem, matchPosition) => {
		if (matchItem.teamScore > 0 || matchItem.opponentScore > 0) {
			lastScoredIndex = matchPosition;
		}
		cumulativeTeamScore += Number(matchItem.teamScore || 0);
		cumulativeOpponentScore += Number(matchItem.opponentScore || 0);
		cumulativeTeamPredicted += matchItem.prediction > 0 ? matchItem.prediction : 0;
		cumulativeOpponentPredicted += matchItem.prediction < 0 ? matchItem.prediction * -1 : 0;
		return {
			weightClass: matchItem.weightClass,
			teamScore: cumulativeTeamScore,
			opponentScore: cumulativeOpponentScore,
			teamPredicted: cumulativeTeamPredicted,
			opponentPredicted: cumulativeOpponentPredicted
		};
	});

	const chartWidth = isCompactViewport ? 360 : 880;
	const chartHeight = isCompactViewport ? 210 : 250;
	const chartMarginLeft = isCompactViewport ? 30 : 40;
	const chartMarginRight = isCompactViewport ? 18 : 26;
	const chartMarginTop = 24;
	const chartMarginBottom = isCompactViewport ? 34 : 32;
	const plotWidth = chartWidth - chartMarginLeft - chartMarginRight;
	const plotHeight = chartHeight - chartMarginTop - chartMarginBottom;

	const maxProgressionValue = Math.max(
		45,
		...progressionPoints.flatMap(point => [point.teamScore, point.opponentScore, point.teamPredicted, point.opponentPredicted])
	);
	const chartMaxY = Math.ceil(maxProgressionValue / 15) * 15;
	const yAxisTicks = [0, chartMaxY / 3, (chartMaxY * 2) / 3, chartMaxY].map(tickValue => Math.round(tickValue));

	const getChartX = (positionIndex) => {
		if (progressionPoints.length <= 1) return chartMarginLeft;
		return chartMarginLeft + (positionIndex / (progressionPoints.length - 1)) * plotWidth;
	};
	const getChartY = (scoreValue) => chartMarginTop + plotHeight - (scoreValue / chartMaxY) * plotHeight;

	const scoredProgression = lastScoredIndex >= 0 ? progressionPoints.slice(0, lastScoredIndex + 1) : [];
	const teamActualPath = scoredProgression
		.map((point, positionIndex) => `${positionIndex === 0 ? "M" : "L"}${getChartX(positionIndex).toFixed(1)},${getChartY(point.teamScore).toFixed(1)}`)
		.join(" ");
	const opponentActualPath = scoredProgression
		.map((point, positionIndex) => `${positionIndex === 0 ? "M" : "L"}${getChartX(positionIndex).toFixed(1)},${getChartY(point.opponentScore).toFixed(1)}`)
		.join(" ");

	const projectionStartIndex = lastScoredIndex >= 0 ? lastScoredIndex : 0;
	const teamStartValue = progressionPoints.length > 0
		? (lastScoredIndex >= 0 ? progressionPoints[lastScoredIndex].teamScore : progressionPoints[0].teamPredicted)
		: 0;
	const opponentStartValue = progressionPoints.length > 0
		? (lastScoredIndex >= 0 ? progressionPoints[lastScoredIndex].opponentScore : progressionPoints[0].opponentPredicted)
		: 0;
	const teamProjectionPath = progressionPoints.length > 0 && lastScoredIndex < progressionPoints.length - 1
		? [
			`M${getChartX(projectionStartIndex).toFixed(1)},${getChartY(teamStartValue).toFixed(1)}`,
			...progressionPoints.slice(projectionStartIndex + 1).map((point, offsetIndex) => {
				const targetIndex = projectionStartIndex + 1 + offsetIndex;
				return `L${getChartX(targetIndex).toFixed(1)},${getChartY(point.teamPredicted).toFixed(1)}`;
			})
		].join(" ")
		: "";
	const opponentProjectionPath = progressionPoints.length > 0 && lastScoredIndex < progressionPoints.length - 1
		? [
			`M${getChartX(projectionStartIndex).toFixed(1)},${getChartY(opponentStartValue).toFixed(1)}`,
			...progressionPoints.slice(projectionStartIndex + 1).map((point, offsetIndex) => {
				const targetIndex = projectionStartIndex + 1 + offsetIndex;
				return `L${getChartX(targetIndex).toFixed(1)},${getChartY(point.opponentPredicted).toFixed(1)}`;
			})
		].join(" ")
		: "";

	const totalProjectedPoints = Math.max(1, eventDetails.teamScorePredicted + eventDetails.opponentScorePredicted);
	const homeProjectionWidth = (eventDetails.teamScorePredicted / totalProjectedPoints) * 100;
	const projectedMargin = eventDetails.teamScorePredicted - eventDetails.opponentScorePredicted;
	const opponentInitials = selectedOpponent ? getTeamInitials(selectedOpponent.name) : "";
	const opponentHeaderLabel = selectedOpponent ? selectedOpponent.name : "Opponent";

	return (
		<div className="page">
			<Nav loggedInUser={ loggedInUser } />

			<div className="opponentmatch-wrapper">
				{isLoading ? (
					<div className="pageLoading">
						<img src="/media/wrestlingloading.gif" alt="Loading..." />
					</div>
				) : !hasTeamManageAccess ? (
					<div className="noAccess">
						<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 -960 960 960"><path d="M480-80q-83 0-156-31.5T197-197q-54-54-85.5-127T80-480q0-83 31.5-156T197-763q54-54 127-85.5T480-880q83 0 156 31.5T763-763q54 54 85.5 127T880-480q0 83-31.5 156T763-197q-54 54-127 85.5T480-80Zm0-80q54 0 104-17.5t92-50.5L228-676q-33 42-50.5 92T160-480q0 134 93 227t227 93Zm252-124q33-42 50.5-92T800-480q0-134-93-227t-227-93q-54 0-104 17.5T284-732l448 448Z"/></svg>
						<a>Unauthorized Access</a>
					</div>
				) : (
					<div className={`opponentmatch container ${ pageActive ? "active" : "" }`}>
						<header>
							<h1>Match Up</h1>
							{selectedOpponent ? <h1 className="subTitle">{ selectedOpponent.name }</h1> : null}
						</header>

						{/* Inline Filter Card */}
						<section className="match-card match-filters-card">
							<div className="match-filters-grid">
								<div className="match-filter-group primary">
									<label htmlFor="opponent-match-school" className="match-filter-label">Opponent</label>
									<select
										id="opponent-match-school"
										className="match-select"
										value={ selectedOpponentId }
										onChange={ changeEvent => selectOpponent(changeEvent.target.value) }
									>
										<option value="">-- Select Opponent --</option>
										{opponentGroups.map((group, groupIndex) => (
											<optgroup key={ groupIndex } label={ group.name }>
												{group.schools.map((school, schoolIndex) => (
													<option key={ schoolIndex } value={ school.id }>{ school.name }</option>
												))}
											</optgroup>
										))}
									</select>
								</div>

								{selectedOpponent ? (
									<div className="match-filter-group">
										<label htmlFor="opponent-match-event" className="match-filter-label">Event Lineup</label>
										<select
											id="opponent-match-event"
											className="match-select"
											value={ selectedEventLineup }
											onChange={ changeEvent => selectEventLineup(changeEvent.target.value) }
										>
											<option value="">-- Default Varsity --</option>
											{opponentEvents.map((opponentEvent, eventIndex) => (
												<option key={ eventIndex } value={ opponentEvent.key }>
													{ `${opponentEvent.name} (${opponentEvent.date.toLocaleDateString()})` }
												</option>
											))}
										</select>
									</div>
								) : null}

								{selectedOpponent && savedLineups.length > 0 ? (
									<div className="match-filter-group">
										<label htmlFor="opponent-match-saved" className="match-filter-label">Saved</label>
										<select
											id="opponent-match-saved"
											className="match-select"
											value={ selectedLineup }
											onChange={ changeEvent => changeSavedLineup(changeEvent.target.value) }
										>
											<option value="">*New</option>
											{savedLineups.map(savedMatch => (
												<option key={ savedMatch.id } value={ savedMatch.id }>{ savedMatch.name }</option>
											))}
										</select>
									</div>
								) : null}
							</div>
						</section>

						{!selectedOpponent ? (
							<section className="match-card match-empty-card">
								Select an opponent school above to load Varsity lineups and projections.
							</section>
						) : isOpponentLoading ? (
							<section className="match-card match-loading-card">
								<img src="/media/wrestlingloading.gif" alt="Loading Opponent Lineup..." />
							</section>
						) : (
							<>
								{/* Top Scoreboard Card */}
								<section className="match-card scoreboard-card">
									<div className="scoreboard-grid">
										<div className="scoreboard-side home">
											<div className="scoreboard-identity">
												<div className="team-badge home">FM</div>
												<div className="scoreboard-name-wrap">
													<div className="scoreboard-team-name">Fort Mill</div>
													<div className="scoreboard-record">{ `${eventDetails.teamWins}W - ${eventDetails.teamLosses}L` }</div>
												</div>
											</div>
											<div className="scoreboard-score-wrap">
												<div className="scoreboard-actual">{ eventDetails.teamScore }</div>
												<div className="scoreboard-projected">{ `Proj: ${eventDetails.teamScorePredicted}` }</div>
											</div>
										</div>

										<div className="scoreboard-center">
											<span className="scoreboard-vs">VS</span>
											<div className="projection-split-bar" aria-label="Projected score split">
												<div className="projection-segment-home" style={{ width: `${homeProjectionWidth.toFixed(1)}%` }}></div>
												<div className="projection-segment-opponent" style={{ width: `${(100 - homeProjectionWidth).toFixed(1)}%` }}></div>
											</div>
											<span className={`projection-margin-pill ${ projectedMargin > 0 ? "home" : projectedMargin < 0 ? "opponent" : "tied" }`}>
												{projectedMargin > 0
													? `FM +${projectedMargin}`
													: projectedMargin < 0
													? `${opponentInitials} +${Math.abs(projectedMargin)}`
													: "TIED"}
											</span>
										</div>

										<div className="scoreboard-side opponent">
											<div className="scoreboard-score-wrap">
												<div className="scoreboard-actual">{ eventDetails.opponentScore }</div>
												<div className="scoreboard-projected">{ `Proj: ${eventDetails.opponentScorePredicted}` }</div>
											</div>
											<div className="scoreboard-identity">
												<div className="scoreboard-name-wrap">
													<div className="scoreboard-team-name">{ selectedOpponent.name }</div>
													<div className="scoreboard-record">{ `${eventDetails.opponentWins}W - ${eventDetails.opponentLosses}L` }</div>
												</div>
												<div className="team-badge opponent">{ opponentInitials }</div>
											</div>
										</div>
									</div>
								</section>

								{/* Score Progression Chart + Starting Weight Card */}
								<section className="match-card">
									<div className="match-card-header">
										<h2 className="match-card-title">Score Progression</h2>
										<span className="match-card-hint">Cumulative Pts</span>
									</div>

									<div className="progression-body">
										<div className="progression-legend">
											<div className="legend-entry">
												<span className="legend-line-solid home"></span>
												<span>Fort Mill Score</span>
											</div>
											<div className="legend-entry">
												<span className="legend-line-dashed home"></span>
												<span>Fort Mill Projected</span>
											</div>
											<div className="legend-entry">
												<span className="legend-line-solid opponent"></span>
												<span>{ `${selectedOpponent.name} Score` }</span>
											</div>
											<div className="legend-entry">
												<span className="legend-line-dashed opponent"></span>
												<span>{ `${selectedOpponent.name} Projected` }</span>
											</div>
										</div>

										<div className="progression-chart-frame">
											<svg
												viewBox={ `0 0 ${chartWidth} ${chartHeight}` }
												className="progression-chart-svg"
												role="img"
												aria-label="Score progression by weight class"
											>
												{yAxisTicks.map((tickValue, tickIndex) => (
													<g key={ `y-tick-${tickIndex}` }>
														<line
															x1={ chartMarginLeft }
															y1={ getChartY(tickValue) }
															x2={ chartWidth - chartMarginRight }
															y2={ getChartY(tickValue) }
															stroke="#e1e3e4"
															strokeDasharray="3,3"
															strokeWidth="1"
														/>
														<text
															x={ chartMarginLeft - 6 }
															y={ getChartY(tickValue) + 3.5 }
															textAnchor="end"
															fontSize={ isCompactViewport ? "9.5" : "11" }
															fontWeight="600"
															fill="#64748b"
														>
															{ tickValue }
														</text>
													</g>
												))}

												{progressionPoints.map((point, positionIndex) => {
													const coordinateX = getChartX(positionIndex);
													const axisLabelY = chartMarginTop + plotHeight + (isCompactViewport ? 14 : 18);
													return (
														<g key={ `x-tick-${point.weightClass}` }>
															<line
																x1={ coordinateX }
																y1={ chartMarginTop }
																x2={ coordinateX }
																y2={ chartMarginTop + plotHeight }
																stroke="#f1f5f9"
																strokeWidth="1"
															/>
															<text
																x={ coordinateX }
																y={ axisLabelY }
																transform={ isCompactViewport ? `rotate(-35 ${coordinateX} ${axisLabelY})` : undefined }
																textAnchor={ isCompactViewport ? "end" : "middle" }
																fontSize={ isCompactViewport ? "9" : "11" }
																fontWeight={ positionIndex === 0 ? "800" : "600" }
																fill={ positionIndex === 0 ? "#3246e5" : "#64748b" }
															>
																{ point.weightClass }
															</text>
														</g>
													);
												})}

												<line
													x1={ chartMarginLeft }
													y1={ chartMarginTop + plotHeight }
													x2={ chartWidth - chartMarginRight }
													y2={ chartMarginTop + plotHeight }
													stroke="#cbd5e1"
													strokeWidth="1.2"
												/>
												<line
													x1={ chartMarginLeft }
													y1={ chartMarginTop }
													x2={ chartMarginLeft }
													y2={ chartMarginTop + plotHeight }
													stroke="#cbd5e1"
													strokeWidth="1.2"
												/>

												{opponentProjectionPath ? (
													<path
														d={ opponentProjectionPath }
														fill="none"
														stroke="#ef4444"
														strokeWidth="2.2"
														strokeDasharray="5,4"
														strokeLinecap="round"
													/>
												) : null}

												{teamProjectionPath ? (
													<path
														d={ teamProjectionPath }
														fill="none"
														stroke="#3246e5"
														strokeWidth="2.2"
														strokeDasharray="5,4"
														strokeLinecap="round"
													/>
												) : null}

												{opponentActualPath ? (
													<path
														d={ opponentActualPath }
														fill="none"
														stroke="#ef4444"
														strokeWidth="2.4"
														strokeLinejoin="round"
													/>
												) : null}

												{teamActualPath ? (
													<path
														d={ teamActualPath }
														fill="none"
														stroke="#3246e5"
														strokeWidth="2.4"
														strokeLinejoin="round"
													/>
												) : null}

												{progressionPoints.map((point, positionIndex) => {
													const isProjectedPoint = positionIndex > lastScoredIndex;
													const teamValue = isProjectedPoint ? point.teamPredicted : point.teamScore;
													const opponentValue = isProjectedPoint ? point.opponentPredicted : point.opponentScore;
													const coordinateX = getChartX(positionIndex);
													const teamPointY = getChartY(teamValue);
													const opponentPointY = getChartY(opponentValue);
													const plotBottomY = chartMarginTop + plotHeight;
													const verticalGap = Math.abs(teamPointY - opponentPointY);
													const isTeamHigher = teamPointY <= opponentPointY;

													let teamLabelX = coordinateX;
													let opponentLabelX = coordinateX;
													let teamLabelY = isTeamHigher ? teamPointY - 7 : teamPointY + 12;
													let opponentLabelY = isTeamHigher ? opponentPointY + 12 : opponentPointY - 7;

													const lowerPointY = isTeamHigher ? opponentPointY : teamPointY;
													if (lowerPointY > plotBottomY - 12) {
														if (verticalGap >= 14) {
															teamLabelY = teamPointY - 7;
															opponentLabelY = opponentPointY - 7;
														} else {
															teamLabelY = teamPointY - 7;
															opponentLabelY = opponentPointY - 7;
															teamLabelX = coordinateX - 7;
															opponentLabelX = coordinateX + 7;
														}
													}

													const dotRadius = isProjectedPoint
														? (isCompactViewport ? "2.6" : "3.2")
														: (isCompactViewport ? "3" : "3.8");
													const labelSize = isCompactViewport ? "8.5" : "10.5";
													const labelWeight = isProjectedPoint ? "600" : "700";
													const opponentLabelColor = isProjectedPoint ? "#ef4444" : "#c5221f";

													return (
														<g key={ `point-group-${point.weightClass}` }>
															<circle
																cx={ coordinateX }
																cy={ opponentPointY }
																r={ dotRadius }
																fill={ isProjectedPoint ? "#ffffff" : "#ef4444" }
																stroke={ isProjectedPoint ? "#ef4444" : "#ffffff" }
																strokeWidth={ isProjectedPoint ? "1.8" : "1.5" }
															/>
															<circle
																cx={ coordinateX }
																cy={ teamPointY }
																r={ dotRadius }
																fill={ isProjectedPoint ? "#ffffff" : "#3246e5" }
																stroke={ isProjectedPoint ? "#3246e5" : "#ffffff" }
																strokeWidth={ isProjectedPoint ? "1.8" : "1.5" }
															/>
															<text
																x={ opponentLabelX }
																y={ opponentLabelY }
																textAnchor="middle"
																fontSize={ labelSize }
																fontWeight={ labelWeight }
																fill={ opponentLabelColor }
																stroke="#ffffff"
																strokeWidth="3"
																strokeLinejoin="round"
																style={{ paintOrder: "stroke" }}
															>
																{ opponentValue }
															</text>
															<text
																x={ teamLabelX }
																y={ teamLabelY }
																textAnchor="middle"
																fontSize={ labelSize }
																fontWeight={ labelWeight }
																fill="#3246e5"
																stroke="#ffffff"
																strokeWidth="3"
																strokeLinejoin="round"
																style={{ paintOrder: "stroke" }}
															>
																{ teamValue }
															</text>
														</g>
													);
												})}
											</svg>
										</div>

										<div className="starting-weight-bar">
											<div className="starting-weight-slider-wrap">
												<div className="starting-weight-label-row">
													<label htmlFor="starting-weight-slider" className="starting-weight-label">Starting Weight</label>
													<span className="starting-weight-pill">{ `Starting Weight: ${startingWeight} lbs` }</span>
												</div>
												<input
													id="starting-weight-slider"
													type="range"
													className="starting-weight-slider"
													min="0"
													max={ standardWeightClasses.length - 1 }
													step="1"
													value={ startingWeightIndex }
													aria-valuetext={ `${startingWeight} lbs` }
													style={{
														"--attr-min": 0,
														"--attr-max": standardWeightClasses.length - 1,
														"--control-value": startingWeightIndex
													}}
													onChange={ changeEvent => updateStartingWeightIndex(changeEvent.target.value) }
												/>
												<div className="starting-weight-ticks" aria-hidden="true">
													<span>106</span>
													<span>132</span>
													<span>157</span>
													<span>190</span>
													<span>285</span>
												</div>
											</div>
										</div>
									</div>
								</section>

								{/* Dual Lineup Card — ESPN Fantasy Football 1-Line Match View */}
								<section className="match-card lineup-card">
									<div className="match-card-header">
										<h2 className="match-card-title">Dual Lineup</h2>
										<span className="match-card-hint">Tap name to edit</span>
									</div>

									<div className="matchup-header-row">
										<div className="matchup-header-cell">Fort Mill</div>
										<div className="matchup-header-cell center">{ isCompactViewport ? "Pts" : "Pts / Proj" }</div>
										<div className="matchup-header-cell center">Wt</div>
										<div className="matchup-header-cell center">{ isCompactViewport ? "Pts" : "Pts / Proj" }</div>
										<div className="matchup-header-cell right">{ opponentHeaderLabel }</div>
									</div>

									<div>
										{lineup.map(matchItem => {
											const homeStateClass = matchItem.teamScore > 0 ? "win" : matchItem.opponentScore > 0 ? "lose" : "";
											const opponentStateClass = matchItem.opponentScore > 0 ? "win" : matchItem.teamScore > 0 ? "lose" : "";
											const homePredicted = matchItem.prediction > 0 ? matchItem.prediction : 0;
											const opponentPredicted = matchItem.prediction < 0 ? matchItem.prediction * -1 : 0;

											return (
												<div key={ matchItem.weightClass } className="matchup-row">
													<button
														type="button"
														className={ `matchup-wrestler-cell ${homeStateClass}` }
														onClick={ () => selectViewPlayer("team", matchItem) }
													>
														<span className="matchup-wrestler-name-row">
															<span className={ `matchup-wrestler-name ${matchItem.team ? "" : "forfeit"}` }>
																{ matchItem.team ? matchItem.team.name : "Forfeit" }
															</span>
															{matchItem.isStaticTeam ? (
																<svg className="matchup-lock-icon" viewBox="0 -960 960 960" aria-label="Locked wrestler">
																	<path d="M240-80q-33 0-56.5-23.5T160-160v-400q0-33 23.5-56.5T240-640h40v-80q0-83 58.5-141.5T480-920q83 0 141.5 58.5T680-720v80h40q33 0 56.5 23.5T800-560v400q0 33-23.5 56.5T720-80H240Zm0-80h480v-400H240v400Zm240-120q33 0 56.5-23.5T560-360q0-33-23.5-56.5T480-440q-33 0-56.5 23.5T400-360q0 33 23.5 56.5T480-280ZM360-640h240v-80q0-50-35-85t-85-35q-50 0-85 35t-35 85v80ZM240-160v-400 400Z" />
																</svg>
															) : null}
														</span>
														<span className="matchup-wrestler-meta">
															{matchItem.team
																? `${matchItem.team.weightClass || matchItem.weightClass} • ${Math.round(matchItem.team.rating)} (${Math.round(matchItem.team.deviation)})`
																: "Open"}
														</span>
													</button>

													<div className={ `matchup-score-cell ${homeStateClass}` }>
														<select
															className={ `matchup-score-select ${homeStateClass}` }
															aria-label={ `Fort Mill score at ${matchItem.weightClass} lbs` }
															value={ matchItem.teamScore }
															onChange={ changeEvent => changeScore("team", matchItem.weightClass, changeEvent.target.value) }
														>
															<option value="0">0</option>
															<option value="3">3</option>
															<option value="4">4</option>
															<option value="5">5</option>
															<option value="6">6</option>
														</select>
														<span className={ `matchup-projected-pts ${homePredicted > 0 ? "home" : ""}` }>
															{ isCompactViewport ? homePredicted : `Proj ${homePredicted}` }
														</span>
													</div>

													<div className="matchup-weight-cell">
														<span className="matchup-weight-badge">{ matchItem.weightClass }</span>
													</div>

													<div className={ `matchup-score-cell ${opponentStateClass}` }>
														<select
															className={ `matchup-score-select ${opponentStateClass}` }
															aria-label={ `${selectedOpponent.name} score at ${matchItem.weightClass} lbs` }
															value={ matchItem.opponentScore }
															onChange={ changeEvent => changeScore("opponent", matchItem.weightClass, changeEvent.target.value) }
														>
															<option value="0">0</option>
															<option value="3">3</option>
															<option value="4">4</option>
															<option value="5">5</option>
															<option value="6">6</option>
														</select>
														<span className={ `matchup-projected-pts ${opponentPredicted > 0 ? "opponent" : ""}` }>
															{ isCompactViewport ? opponentPredicted : `Proj ${opponentPredicted}` }
														</span>
													</div>

													<button
														type="button"
														className={ `matchup-wrestler-cell opponent ${opponentStateClass}` }
														onClick={ () => selectViewPlayer("opponent", matchItem) }
													>
														<span className="matchup-wrestler-name-row">
															{matchItem.isStaticOpponent ? (
																<svg className="matchup-lock-icon" viewBox="0 -960 960 960" aria-label="Locked wrestler">
																	<path d="M240-80q-33 0-56.5-23.5T160-160v-400q0-33 23.5-56.5T240-640h40v-80q0-83 58.5-141.5T480-920q83 0 141.5 58.5T680-720v80h40q33 0 56.5 23.5T800-560v400q0 33-23.5 56.5T720-80H240Zm0-80h480v-400H240v400Zm240-120q33 0 56.5-23.5T560-360q0-33-23.5-56.5T480-440q-33 0-56.5 23.5T400-360q0 33 23.5 56.5T480-280ZM360-640h240v-80q0-50-35-85t-85-35q-50 0-85 35t-35 85v80ZM240-160v-400 400Z" />
																</svg>
															) : null}
															<span className={ `matchup-wrestler-name ${matchItem.opponent ? "" : "forfeit"}` }>
																{ matchItem.opponent ? matchItem.opponent.name : "Forfeit" }
															</span>
														</span>
														<span className="matchup-wrestler-meta">
															{matchItem.opponent
																? `${matchItem.opponent.weightClass || matchItem.weightClass} • ${Math.round(matchItem.opponent.rating)} (${Math.round(matchItem.opponent.deviation)})`
																: "Open"}
														</span>
													</button>
												</div>
											);
										})}
									</div>

									<div className="save-lineup-footer">
										<input
											type="text"
											className="save-lineup-input"
											placeholder="Lineup name..."
											aria-label="Lineup name"
											value={ saveName }
											onChange={ changeEvent => setSaveName(changeEvent.target.value) }
										/>
										<div className="save-lineup-actions">
											<button
												type="button"
												className="match-btn primary"
												disabled={ !saveName.trim() || isSaving }
												onClick={ () => saveLineup("save") }
											>
												{ isSaving ? "Saving..." : "Save" }
											</button>
											{selectedLineup ? (
												<>
													<button
														type="button"
														className="match-btn secondary"
														disabled={ !saveName.trim() || isSaving }
														onClick={ () => saveLineup("copy") }
													>
														Copy
													</button>
													<button
														type="button"
														className="match-btn danger"
														disabled={ isSaving }
														onClick={ () => saveLineup("delete") }
													>
														Delete
													</button>
												</>
											) : null}
										</div>
									</div>

									{saveStatus ? (
										<div className={ `save-status-banner ${saveStatus.tone}` } role="status">
											{ saveStatus.message }
										</div>
									) : null}
								</section>
							</>
						)}
					</div>
				)}
			</div>

			{/* Native Dialog Bottom Sheet (mobile) / Modal (desktop) */}
			<dialog
				ref={ dialogRef }
				className="wrestler-dialog"
				closedby="any"
				aria-labelledby="wrestler-dialog-heading"
			>
				{viewPlayer ? (
					<>
						<div className="wrestler-dialog-handle" aria-hidden="true"></div>
						<header className="wrestler-dialog-header">
							<div>
								<h1 id="wrestler-dialog-heading" className="wrestler-dialog-title">
									{viewPlayer.side === "team" && viewPlayer.match.team ? (
										<a href={ `/portal/wrestlerreport.html?id=${viewPlayer.match.team.id}` } target="_blank" rel="noopener noreferrer">
											{ viewPlayer.match.team.name }
										</a>
									) : viewPlayer.side === "opponent" && viewPlayer.match.opponent ? (
										<a href={ `/portal/wrestlerreport.html?id=${viewPlayer.match.opponent.id}` } target="_blank" rel="noopener noreferrer">
											{ viewPlayer.match.opponent.name }
										</a>
									) : (
										"Forfeit"
									)}
								</h1>
								<div className="wrestler-dialog-meta">
									{viewPlayer.side === "team" && viewPlayer.match.team
										? `${viewPlayer.teamLabel} • ${viewPlayer.match.weightClass} lbs • ${Math.round(viewPlayer.match.team.rating)} / ${Math.round(viewPlayer.match.team.deviation)}`
										: viewPlayer.side === "opponent" && viewPlayer.match.opponent
										? `${viewPlayer.teamLabel} • ${viewPlayer.match.weightClass} lbs • ${Math.round(viewPlayer.match.opponent.rating)} / ${Math.round(viewPlayer.match.opponent.deviation)}`
										: `${viewPlayer.teamLabel} • ${viewPlayer.match.weightClass} lbs • Open Slot`}
								</div>
							</div>

							<button
								type="button"
								className="wrestler-dialog-close"
								aria-label="Close wrestler editor"
								onClick={ () => setViewPlayer(null) }
							>
								<svg viewBox="0 -960 960 960">
									<path d="m256-200-56-56 224-224-224-224 56-56 224 224 224-224 56 56-224 224 224 224-56 56-224-224-224 224Z" />
								</svg>
							</button>
						</header>

						<div className="wrestler-dialog-body">
							<section className="wrestler-dialog-section">
								<h2 className="wrestler-dialog-section-title">Comparison Probability</h2>
								{viewPlayer.match.team && viewPlayer.match.opponent ? (
									<div className="dialog-probability-wrap">
										<ProbabilityChart team={ viewPlayer.match.team } opponent={ viewPlayer.match.opponent } />
									</div>
								) : (
									<div className="dialog-empty-note">
										No head-to-head probability — one side is currently a forfeit.
									</div>
								)}
							</section>

							<section className="wrestler-dialog-section">
								<h2 className="wrestler-dialog-section-title">Alternate Wrestlers</h2>

								<div className="alternate-row">
									<div className="alternate-identity">
										<span className="alternate-weight-chip">{ viewPlayer.match.weightClass }</span>
										<div className="alternate-details">
											<div className="alternate-name">Forfeit</div>
											<div className="alternate-meta">Leave this weight class open</div>
										</div>
									</div>
									<button
										type="button"
										className="alternate-select-btn"
										onClick={ () => selectAlternate(viewPlayer.side, viewPlayer.match, null) }
									>
										Select
									</button>
								</div>

								<div className="alternate-group-heading">Top Picks</div>
								{viewPlayer.topPicks.length === 0 ? (
									<div className="dialog-empty-note">No Varsity wrestlers within one weight class.</div>
								) : (
									viewPlayer.topPicks.map(topPick => {
										const assignedMatch = lineup.find(matchItem =>
											(matchItem.team && matchItem.team.id === topPick.id) ||
											(matchItem.opponent && matchItem.opponent.id === topPick.id)
										);
										return (
											<div key={ `top-${topPick.id}` } className="alternate-row">
												<div className="alternate-identity">
													<span className="alternate-weight-chip">{ topPick.weightClass }</span>
													<div className="alternate-details">
														<div className="alternate-name">
															<a href={ `/portal/wrestlerreport.html?id=${topPick.id}` } target="_blank" rel="noopener noreferrer">
																{ topPick.name }
															</a>
														</div>
														<div className="alternate-meta">
															{ `${Math.round(topPick.rating)} / ${Math.round(topPick.deviation)} • ${assignedMatch ? `Assigned: ${assignedMatch.weightClass}` : "Available"}` }
														</div>
													</div>
												</div>
												<button
													type="button"
													className="alternate-select-btn"
													onClick={ () => selectAlternate(viewPlayer.side, viewPlayer.match, topPick.id) }
												>
													Select
												</button>
											</div>
										);
									})
								)}

								<div className="alternate-group-heading">Alternates</div>
								{viewPlayer.alternatePicks.length === 0 ? (
									<div className="dialog-empty-note">No additional Varsity wrestlers available.</div>
								) : (
									viewPlayer.alternatePicks.map(alternatePick => {
										const assignedMatch = lineup.find(matchItem =>
											(matchItem.team && matchItem.team.id === alternatePick.id) ||
											(matchItem.opponent && matchItem.opponent.id === alternatePick.id)
										);
										return (
											<div key={ `alt-${alternatePick.id}` } className="alternate-row">
												<div className="alternate-identity">
													<span className="alternate-weight-chip">{ alternatePick.weightClass }</span>
													<div className="alternate-details">
														<div className="alternate-name">
															<a href={ `/portal/wrestlerreport.html?id=${alternatePick.id}` } target="_blank" rel="noopener noreferrer">
																{ alternatePick.name }
															</a>
														</div>
														<div className="alternate-meta">
															{ `${Math.round(alternatePick.rating)} / ${Math.round(alternatePick.deviation)} • ${assignedMatch ? `Assigned: ${assignedMatch.weightClass}` : "Unassigned"}` }
														</div>
													</div>
												</div>
												<button
													type="button"
													className="alternate-select-btn"
													onClick={ () => selectAlternate(viewPlayer.side, viewPlayer.match, alternatePick.id) }
												>
													Select
												</button>
											</div>
										);
									})
								)}
							</section>
						</div>
					</>
				) : null}
			</dialog>
		</div>
	);
};

ReactDOM.createRoot(document.getElementById("root") || document.createElement("div")).render(<OpponentMatch />);
export default OpponentMatch;
