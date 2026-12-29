import React, { useEffect, useState } from "react";
import ReactDOM from "react-dom/client";
import Nav from "./nav.jsx";
import "./include/index.css";
import "./include/tournamentlineup.css";

const WEIGHT_CLASSES = ["106", "113", "120", "126", "132", "138", "144", "150", "157", "165", "175", "190", "215", "285"];

const TournamentLineup = () => {
	const [pageActive, setPageActive] = useState(false);
	const [isLoading, setIsLoading] = useState(true);
	const [loggedInUser, setLoggedInUser] = useState(null);
	const [seasonName, setSeasonName] = useState("");
	const [wrestlers, setWrestlers] = useState([]);
	const [schools, setSchools] = useState([]);
	const [selectedTeamIds, setSelectedTeamIds] = useState([]);
	const [draftTeamIds, setDraftTeamIds] = useState([]);
	const [isTeamModalOpen, setIsTeamModalOpen] = useState(false);
	const [teamPickerSearch, setTeamPickerSearch] = useState("");
	const [isGeneratingMatchUps, setIsGeneratingMatchUps] = useState(false);
	const [autoFillLineup, setAutoFillLineup] = useState({});
	const [selectedLineup, setSelectedLineup] = useState({});
	const [pickerWeightClass, setPickerWeightClass] = useState(null);
	const [pickerSearch, setPickerSearch] = useState("");
	const [statusNotice, setStatusNotice] = useState("");

	// --- Initial Data Fetch (Current Season Only) ---
	useEffect(() => {
		setIsLoading(true);
		fetch("/api/tournamentlineupload")
			.then((apiResponse) => {
				if (apiResponse.status === 401) {
					return { unauthorized: true };
				}
				if (apiResponse.ok) {
					return apiResponse.json();
				}
				throw new Error(apiResponse.statusText);
			})
			.then((payload) => {
				if (payload.unauthorized) {
					setLoggedInUser(null);
					setIsLoading(false);
					return;
				}
				const initialAutoFill = payload.autoFillLineup || {};
				setLoggedInUser(payload.loggedInUser || null);
				setSeasonName(payload.seasonName || "");
				setSchools(payload.schools || []);
				setWrestlers((payload.wrestlers || []).map((wrestlerItem) => ({
					...wrestlerItem,
					matchUps: wrestlerItem.matchUps || []
				})));
				setAutoFillLineup(initialAutoFill);
				setSelectedLineup({ ...initialAutoFill });
				setPageActive(true);
				setIsLoading(false);
			})
			.catch((fetchError) => {
				console.warn("Error loading tournament lineup:", fetchError);
				setIsLoading(false);
			});
	}, []);

	// --- Close Picker Modals on Escape ---
	useEffect(() => {
		if (!pickerWeightClass && !isTeamModalOpen) return;
		const handleKeyDown = (keyEvent) => {
			if (keyEvent.key === "Escape") {
				if (pickerWeightClass) {
					setPickerWeightClass(null);
					setPickerSearch("");
				}
				if (isTeamModalOpen && !isGeneratingMatchUps) {
					setIsTeamModalOpen(false);
					setTeamPickerSearch("");
				}
			}
		};
		window.addEventListener("keydown", handleKeyDown);
		return () => window.removeEventListener("keydown", handleKeyDown);
	}, [pickerWeightClass, isTeamModalOpen, isGeneratingMatchUps]);

	// --- Access Control (teamManage or myteam only) ---
	const hasAccess = Boolean(
		loggedInUser &&
		Array.isArray(loggedInUser.privileges) &&
		loggedInUser.privileges.some((privilegeItem) => {
			const tokenValue = typeof privilegeItem === "string"
				? privilegeItem
				: (privilegeItem && (privilegeItem.token || privilegeItem.name));
			return tokenValue === "teamManage" || tokenValue === "myteam";
		})
	);

	// --- School Lookup & Grouping (Matches opponentreport.jsx) ---
	const schoolsById = {};
	schools.forEach((schoolItem) => {
		schoolsById[String(schoolItem.id)] = schoolItem;
	});

	const schoolGroups = [...new Set(schools.map((schoolItem) => `${schoolItem.classification || "N/A"}|${schoolItem.region || "N/A"}`))]
		.map((schoolGroup) => {
			const [classification, region] = schoolGroup.split("|");
			return {
				name: `${classification} - ${region}`,
				classification,
				region,
				schools: schools
					.filter((schoolItem) => `${schoolItem.classification || "N/A"}|${schoolItem.region || "N/A"}` === schoolGroup)
					.sort((schoolA, schoolB) => schoolA.name > schoolB.name ? 1 : -1)
			};
		})
		.sort((groupA, groupB) =>
			(/\d/.test(groupB.classification?.[0]) - /\d/.test(groupA.classification?.[0])) ||
			(/\d/.test(groupA.classification?.[0])
				? groupB.classification[0].localeCompare(groupA.classification[0])
				: (groupA.classification).localeCompare(groupB.classification)
			) ||
			(groupA.region || "").localeCompare(groupB.region || "", undefined, { numeric: true })
		);

	const normalizedTeamSearch = teamPickerSearch.trim().toLowerCase();
	const filteredSchoolGroups = schoolGroups
		.map((groupItem) => {
			if (!normalizedTeamSearch) return groupItem;
			const groupMatches = groupItem.name.toLowerCase().includes(normalizedTeamSearch)
				|| (groupItem.classification || "").toLowerCase().includes(normalizedTeamSearch)
				|| (groupItem.region || "").toLowerCase().includes(normalizedTeamSearch);
			if (groupMatches) return groupItem;
			return {
				...groupItem,
				schools: groupItem.schools.filter((schoolItem) => (schoolItem.name || "").toLowerCase().includes(normalizedTeamSearch))
			};
		})
		.filter((groupItem) => groupItem.schools.length > 0);

	// --- Lookup Maps & Summary KPIs ---
	const wrestlersById = {};
	wrestlers.forEach((wrestlerItem) => {
		wrestlersById[wrestlerItem.id] = wrestlerItem;
	});

	const assignedWeightByWrestlerId = {};
	WEIGHT_CLASSES.forEach((weightClass) => {
		const assignedId = selectedLineup[weightClass];
		if (assignedId) {
			assignedWeightByWrestlerId[assignedId] = weightClass;
		}
	});

	let filledCount = 0;
	let stateQualifierSelectedCount = 0;
	let statePlacerSelectedCount = 0;
	let totalMatchUpsCount = 0;

	WEIGHT_CLASSES.forEach((weightClass) => {
		const wrestlerItem = wrestlersById[selectedLineup[weightClass]];
		if (!wrestlerItem) return;
		filledCount += 1;
		if (wrestlerItem.stateQualifierCount > 0) stateQualifierSelectedCount += 1;
		if ((wrestlerItem.statePlacements || []).length > 0) statePlacerSelectedCount += 1;
		totalMatchUpsCount += (wrestlerItem.matchUps || []).length;
	});

	// --- Picker Modal Candidate Grouping & Filtering ---
	const normalizedSearch = pickerSearch.trim().toLowerCase();
	const filteredModalWrestlers = pickerWeightClass
		? wrestlers.filter((wrestlerItem) => !normalizedSearch || wrestlerItem.name.toLowerCase().includes(normalizedSearch))
		: [];

	const weightClassCandidates = pickerWeightClass
		? filteredModalWrestlers
			.filter((wrestlerItem) => {
				const stats = wrestlerItem.seasonWeightStats && wrestlerItem.seasonWeightStats[pickerWeightClass];
				return stats && (stats.wins + stats.losses) > 0;
			})
			.sort((firstWrestler, secondWrestler) => {
				const firstStats = firstWrestler.seasonWeightStats[pickerWeightClass];
				const secondStats = secondWrestler.seasonWeightStats[pickerWeightClass];
				if (secondStats.points !== firstStats.points) return secondStats.points - firstStats.points;
				if (secondStats.wins !== firstStats.wins) return secondStats.wins - firstStats.wins;
				return firstWrestler.name.localeCompare(secondWrestler.name);
			})
		: [];

	const weightClassCandidateIds = new Set(weightClassCandidates.map((wrestlerItem) => wrestlerItem.id));
	const otherEligibleWrestlers = filteredModalWrestlers
		.filter((wrestlerItem) => !weightClassCandidateIds.has(wrestlerItem.id))
		.sort((firstWrestler, secondWrestler) => firstWrestler.name.localeCompare(secondWrestler.name));

	// --- Lineup Selection Handlers ---
	const handleSelectWrestler = (targetWeightClass, wrestlerId) => {
		const previousWeightForWrestler = wrestlerId ? assignedWeightByWrestlerId[wrestlerId] : null;
		const updatedLineup = { ...selectedLineup };

		if (previousWeightForWrestler && previousWeightForWrestler !== targetWeightClass) {
			updatedLineup[previousWeightForWrestler] = "";
			const movedWrestler = wrestlersById[wrestlerId];
			setStatusNotice(`Moved ${movedWrestler ? movedWrestler.name : "wrestler"} from ${previousWeightForWrestler} lbs to ${targetWeightClass} lbs.`);
		} else {
			setStatusNotice("");
		}

		updatedLineup[targetWeightClass] = wrestlerId || "";
		setSelectedLineup(updatedLineup);
		setPickerWeightClass(null);
		setPickerSearch("");
	};

	const handleResetAutoFill = () => {
		setSelectedLineup({ ...autoFillLineup });
		setStatusNotice("Lineup reset to current-season Varsity auto-fill.");
	};

	const handleClearAll = () => {
		const emptyLineup = {};
		WEIGHT_CLASSES.forEach((weightClass) => {
			emptyLineup[weightClass] = "";
		});
		setSelectedLineup(emptyLineup);
		setStatusNotice("");
	};

	// --- Event Team Selection & Match-Up Generation ---
	const fetchMatchUpsForTeams = (targetTeamIds, closeModal = false) => {
		const normalizedIds = [...new Set((targetTeamIds || []).map((id) => String(id).trim()).filter(Boolean))];
		if (normalizedIds.length === 0) {
			setSelectedTeamIds([]);
			setWrestlers((prevWrestlers) => prevWrestlers.map((wrestlerItem) => ({
				...wrestlerItem,
				matchUps: []
			})));
			if (closeModal) {
				setIsTeamModalOpen(false);
				setTeamPickerSearch("");
			}
			setStatusNotice("Cleared event teams and match-ups.");
			return;
		}

		setIsGeneratingMatchUps(true);
		fetch("/api/tournamentlineupmatchups", {
			method: "POST",
			headers: { "Content-Type": "application/json" },
			body: JSON.stringify({ teamIds: normalizedIds })
		})
			.then((apiResponse) => {
				if (apiResponse.ok) {
					return apiResponse.json();
				}
				throw new Error(apiResponse.statusText || "Failed to generate match-ups");
			})
			.then((payload) => {
				const matchUpsByWrestlerId = payload.matchUpsByWrestlerId || {};
				setWrestlers((prevWrestlers) => prevWrestlers.map((wrestlerItem) => ({
					...wrestlerItem,
					matchUps: matchUpsByWrestlerId[wrestlerItem.id] || []
				})));
				setSelectedTeamIds(normalizedIds);
				if (closeModal) {
					setIsTeamModalOpen(false);
					setTeamPickerSearch("");
				}
				setStatusNotice(`Generated match-ups for ${normalizedIds.length} participating team${normalizedIds.length === 1 ? "" : "s"}.`);
			})
			.catch((fetchError) => {
				console.warn("Error generating tournament match-ups:", fetchError);
				setStatusNotice("Failed to generate match-ups. Please try again.");
			})
			.finally(() => {
				setIsGeneratingMatchUps(false);
			});
	};

	const handleOpenTeamModal = () => {
		setDraftTeamIds([...selectedTeamIds]);
		setTeamPickerSearch("");
		setIsTeamModalOpen(true);
	};

	const handleToggleDraftTeam = (schoolId) => {
		const idString = String(schoolId);
		setDraftTeamIds((prevDraft) => (
			prevDraft.includes(idString)
				? prevDraft.filter((existingId) => existingId !== idString)
				: [...prevDraft, idString]
		));
	};

	const handleToggleDraftGroup = (groupSchools) => {
		const groupIds = groupSchools.map((schoolItem) => String(schoolItem.id));
		const draftSet = new Set(draftTeamIds);
		const allSelected = groupIds.length > 0 && groupIds.every((id) => draftSet.has(id));
		if (allSelected) {
			const groupIdSet = new Set(groupIds);
			setDraftTeamIds((prevDraft) => prevDraft.filter((id) => !groupIdSet.has(id)));
		} else {
			setDraftTeamIds((prevDraft) => [...new Set([...prevDraft, ...groupIds])]);
		}
	};

	const handleRemoveSelectedTeam = (schoolId) => {
		const idString = String(schoolId);
		const nextTeamIds = selectedTeamIds.filter((existingId) => existingId !== idString);
		fetchMatchUpsForTeams(nextTeamIds, false);
	};

	const handleClearSelectedTeams = () => {
		fetchMatchUpsForTeams([], false);
	};

	// --- CSV Export (Zero-Library Excel-Compatible Download) ---
	const handleExportCsv = () => {
		const escapeCsvCell = (rawValue) => {
			const textValue = rawValue === null || rawValue === undefined ? "" : String(rawValue);
			if (/[",\n\r]/.test(textValue)) {
				return `"${textValue.replace(/"/g, "\"\"")}"`;
			}
			return textValue;
		};

		const headerRow = [
			"Weight Class",
			"Name",
			"Grade",
			"Career Record",
			"Season Record",
			"In-State Record",
			"State Placements",
			"State Qualifier",
			"Tournament Placements",
			"Match-Ups"
		];

		const dataRows = WEIGHT_CLASSES.map((weightClass) => {
			const wrestlerItem = selectedLineup[weightClass] ? wrestlersById[selectedLineup[weightClass]] : null;
			if (!wrestlerItem) {
				return [weightClass, "Open", "", "", "", "", "", "", "", ""];
			}

			const gradeText = wrestlerItem.grade && wrestlerItem.grade !== "—" ? wrestlerItem.grade : "";
			const careerRecordText = `${wrestlerItem.careerWins} - ${wrestlerItem.careerLosses}`;
			const seasonRecordText = `${wrestlerItem.seasonWins || 0} - ${wrestlerItem.seasonLosses || 0}`;
			const inStateRecordText = `${wrestlerItem.inStateWins || 0} - ${wrestlerItem.inStateLosses || 0}`;
			const statePlacementsText = (wrestlerItem.statePlacements || [])
				.map((placementItem) => `${placementItem.year}: ${placementItem.placeLabel}${placementItem.weightClass ? ` (${placementItem.weightClass} lbs)` : ""}`)
				.join("; ");
			const stateQualifierText = wrestlerItem.stateQualifierCount > 0
				? `${wrestlerItem.stateQualifierCount}x${wrestlerItem.stateQualifierYears?.length ? ` (${wrestlerItem.stateQualifierYears.join(", ")})` : ""}`
				: "";
			const tournamentPlacementsText = (wrestlerItem.tournamentPlacements || [])
				.map((placementItem) => `${placementItem.placeLabel} - ${placementItem.eventName}${placementItem.weightClass ? ` (${placementItem.weightClass})` : ""}`)
				.join("; ");
			const matchUpsText = (wrestlerItem.matchUps || [])
				.map((matchUpItem) => `Beat ${matchUpItem.opponentName}${matchUpItem.opponentTeam ? ` (${matchUpItem.opponentTeam})` : ""}${matchUpItem.winCount > 1 ? ` (${matchUpItem.winCount}x)` : ""}`)
				.join("; ");

			return [
				weightClass,
				wrestlerItem.name,
				gradeText,
				careerRecordText,
				seasonRecordText,
				inStateRecordText,
				statePlacementsText,
				stateQualifierText,
				tournamentPlacementsText,
				matchUpsText
			];
		});

		const csvContent = "\uFEFF" + [headerRow, ...dataRows]
			.map((rowCells) => rowCells.map(escapeCsvCell).join(","))
			.join("\r\n");

		const csvBlob = new Blob([csvContent], { type: "text/csv;charset=utf-8;" });
		const blobUrl = URL.createObjectURL(csvBlob);
		const downloadLink = document.createElement("a");
		downloadLink.href = blobUrl;
		downloadLink.download = `tournament-lineup-${seasonName || "current"}.csv`;
		document.body.appendChild(downloadLink);
		downloadLink.click();
		downloadLink.remove();
		setTimeout(() => URL.revokeObjectURL(blobUrl), 60000);
	};

	return (
		<div className="page">
			<Nav loggedInUser={loggedInUser} />

			<div className="tournamentlineup-content">
				{isLoading ? (
					<div className="pageLoading">
						<img src="/media/wrestlingloading.gif" alt="Loading..." />
					</div>
				) : !hasAccess ? (
					<div className="noAccess">
						<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 -960 960 960"><path d="M480-80q-83 0-156-31.5T197-197q-54-54-85.5-127T80-480q0-83 31.5-156T197-763q54-54 127-85.5T480-880q83 0 156 31.5T763-763q54 54 85.5 127T880-480q0 83-31.5 156T763-197q-54 54-127 85.5T480-80Zm0-80q54 0 104-17.5t92-50.5L228-676q-33 42-50.5 92T160-480q0 134 93 227t227 93Zm252-124q33-42 50.5-92T800-480q0-134-93-227t-227-93q-54 0-104 17.5T284-732l448 448Z"/></svg>
						<a>Unauthorized Access</a>
					</div>
				) : (
					<div className={`tournamentlineup container ${pageActive ? "active" : ""}`}>
						{/* --- Header & Controls --- */}
						<header>
							<h1>Tournament Lineup</h1>
						</header>

						<div className="lineup-controls-row">
							{seasonName ? (
								<span className="lineup-season-chip">{seasonName} Season</span>
							) : null}
							<button
								type="button"
								className="lineup-btn lineup-btn-primary"
								onClick={handleOpenTeamModal}
							>
								{selectedTeamIds.length > 0 ? `Event Teams (${selectedTeamIds.length})` : "Select Event Teams"}
							</button>
							<button
								type="button"
								className="lineup-btn lineup-btn-secondary"
								onClick={handleResetAutoFill}
							>
								Reset to Auto-Fill
							</button>
							<button
								type="button"
								className="lineup-btn lineup-btn-secondary"
								onClick={handleExportCsv}
							>
								Export CSV
							</button>
							<button
								type="button"
								className="lineup-btn lineup-btn-ghost"
								onClick={handleClearAll}
							>
								Clear Lineup
							</button>
						</div>

						{selectedTeamIds.length > 0 ? (
							<div className="selected-teams-bar">
								<span className="selected-teams-label">
									Event Teams ({selectedTeamIds.length}):
								</span>
								<div className="selected-teams-chips">
									{selectedTeamIds.map((teamId) => {
										const schoolObj = schoolsById[String(teamId)];
										const teamName = schoolObj ? schoolObj.name : teamId;
										return (
											<span key={teamId} className="selected-team-chip">
												<span>{teamName}</span>
												<button
													type="button"
													className="selected-team-chip-remove"
													aria-label={`Remove ${teamName}`}
													disabled={isGeneratingMatchUps}
													onClick={() => handleRemoveSelectedTeam(teamId)}
												>
													×
												</button>
											</span>
										);
									})}
								</div>
								<button
									type="button"
									className="lineup-btn lineup-btn-ghost selected-teams-clear"
									disabled={isGeneratingMatchUps}
									onClick={handleClearSelectedTeams}
								>
									Clear Teams
								</button>
							</div>
						) : null}

						{statusNotice ? (
							<div className="lineup-status-banner" role="status">
								<span>{statusNotice}</span>
								<button
									type="button"
									className="lineup-status-dismiss"
									aria-label="Dismiss notice"
									onClick={() => setStatusNotice("")}
								>
									×
								</button>
							</div>
						) : null}

						{/* --- Lineup Summary KPIs --- */}
						<div className="lineup-kpis-grid">
							<div className="lineup-kpi-card">
								<span className="lineup-kpi-label">Filled Spots</span>
								<span className="lineup-kpi-value">{filledCount} / 14</span>
							</div>
							<div className="lineup-kpi-card">
								<span className="lineup-kpi-label">State Qualifiers</span>
								<span className="lineup-kpi-value">{stateQualifierSelectedCount}</span>
							</div>
							<div className="lineup-kpi-card">
								<span className="lineup-kpi-label">State Placers</span>
								<span className="lineup-kpi-value">{statePlacerSelectedCount}</span>
							</div>
							<div className="lineup-kpi-card">
								<span className="lineup-kpi-label">Match-Ups</span>
								<span className="lineup-kpi-value">{totalMatchUpsCount}</span>
							</div>
						</div>

						{/* --- 14 Standard Weight Class Cards --- */}
						<div className="lineup-cards-list">
							{WEIGHT_CLASSES.map((weightClass) => {
								const selectedWrestlerId = selectedLineup[weightClass] || "";
								const selectedWrestler = selectedWrestlerId ? wrestlersById[selectedWrestlerId] : null;
								const isOpenSpot = !selectedWrestler;

								return (
									<div
										key={weightClass}
										className={`lineup-weight-card ${isOpenSpot ? "is-open" : ""}`}
									>
										<div className="lineup-card-top">
											<div className="lineup-card-identity">
												<span className="lineup-weight-badge">{weightClass} LBS</span>

												{isOpenSpot ? (
													<span className="lineup-open-label">Open / Unfilled</span>
												) : (
													<div className="lineup-wrestler-main">
														<div className="lineup-wrestler-name-row">
															<a
																href={`/portal/wrestlerreport.html?id=${selectedWrestler.id}`}
																target="_blank"
																rel="noopener noreferrer"
																className="lineup-wrestler-link"
															>
																{selectedWrestler.name}
															</a>
														</div>

														<div className="lineup-meta-badges">
															<span className="lineup-meta-pill">
																Grade: {selectedWrestler.grade || "—"}
															</span>
															<span className="lineup-meta-pill career-record">
																Career: {selectedWrestler.careerWins} - {selectedWrestler.careerLosses}
															</span>
															<span className="lineup-meta-pill season-record">
																Season: {selectedWrestler.seasonWins || 0} - {selectedWrestler.seasonLosses || 0}
															</span>
															<span className="lineup-meta-pill instate-record">
																In-State: {selectedWrestler.inStateWins || 0} - {selectedWrestler.inStateLosses || 0}
															</span>
															{selectedWrestler.rating ? (
																<span className="lineup-meta-pill glicko-pill">
																	Glicko: {selectedWrestler.rating}
																</span>
															) : null}
														</div>
													</div>
												)}
											</div>

											<div className="lineup-card-actions">
												{!isOpenSpot ? (
													<button
														type="button"
														className="lineup-btn lineup-btn-ghost"
														onClick={() => handleSelectWrestler(weightClass, "")}
													>
														Clear
													</button>
												) : null}
												<button
													type="button"
													className="lineup-btn lineup-btn-secondary"
													onClick={() => {
														setPickerWeightClass(weightClass);
														setPickerSearch("");
													}}
												>
													{isOpenSpot ? "Select Wrestler" : "Change"}
												</button>
											</div>
										</div>

										{!isOpenSpot ? (
											<div className="seeding-criteria-grid">
												{/* 1. State Placements */}
												<div className="seeding-section">
													<span className="seeding-section-label">State Placements</span>
													{selectedWrestler.statePlacements && selectedWrestler.statePlacements.length > 0 ? (
														<div className="seeding-chip-list">
															{selectedWrestler.statePlacements.map((placementItem, placementIdx) => {
																const placeClass = placementItem.place <= 3 ? `place-${placementItem.place}` : "";
																return (
																	<div key={`${placementItem.year}-${placementIdx}`} className={`seeding-chip ${placeClass}`}>
																		<span>{placementItem.year}: {placementItem.placeLabel}</span>
																		{placementItem.weightClass ? (
																			<span>{placementItem.weightClass} lbs</span>
																		) : null}
																	</div>
																);
															})}
														</div>
													) : (
														<span className="seeding-empty">None</span>
													)}
												</div>

												{/* 2. State Qualifier */}
												<div className="seeding-section">
													<span className="seeding-section-label">State Qualifier</span>
													<div className="seeding-qualifier-row">
														<span className={`seeding-qualifier-count ${selectedWrestler.stateQualifierCount > 0 ? "active" : ""}`}>
															{selectedWrestler.stateQualifierCount}x
														</span>
														{selectedWrestler.stateQualifierYears && selectedWrestler.stateQualifierYears.length > 0 ? (
															<span className="seeding-qualifier-years">
																({selectedWrestler.stateQualifierYears.join(", ")})
															</span>
														) : (
															<span className="seeding-empty">No state appearances</span>
														)}
													</div>
												</div>

												{/* 3. Season Varsity Tournament Placements */}
												<div className="seeding-section">
													<span className="seeding-section-label">Tournament Placements ({seasonName})</span>
													{selectedWrestler.tournamentPlacements && selectedWrestler.tournamentPlacements.length > 0 ? (
														<div className="seeding-chip-list">
															{selectedWrestler.tournamentPlacements.map((placementItem, placementIdx) => {
																const placeClass = placementItem.place <= 3 ? `place-${placementItem.place}` : "";
																return (
																	<div key={`${placementItem.eventName}-${placementIdx}`} className={`seeding-chip ${placeClass}`}>
																		<span>{placementItem.placeLabel} • {placementItem.eventName}</span>
																		{placementItem.weightClass ? (
																			<span>{placementItem.weightClass}</span>
																		) : null}
																	</div>
																);
															})}
														</div>
													) : (
														<span className="seeding-empty">None</span>
													)}
												</div>

												{/* 4. Match-Ups vs Selected Event Teams */}
												<div className="seeding-section">
													<span className="seeding-section-label">Match-Ups</span>
													{isGeneratingMatchUps ? (
														<span className="seeding-empty">Updating match-ups...</span>
													) : selectedTeamIds.length === 0 ? (
														<span className="seeding-empty">Select event teams to view</span>
													) : selectedWrestler.matchUps && selectedWrestler.matchUps.length > 0 ? (
														<div className="seeding-chip-list">
															{selectedWrestler.matchUps.map((matchUpItem, matchUpIdx) => (
																<div
																	key={`${matchUpItem.opponentSqlId || matchUpItem.opponentName}-${matchUpItem.schoolId || matchUpIdx}`}
																	className="matchup-item"
																>
																	<span className="matchup-opponent">
																		Beat {matchUpItem.opponentName}{matchUpItem.opponentTeam ? ` (${matchUpItem.opponentTeam})` : ""}
																	</span>
																	{matchUpItem.winCount > 1 ? (
																		<span className="matchup-count-badge">{matchUpItem.winCount}x</span>
																	) : null}
																</div>
															))}
														</div>
													) : (
														<span className="seeding-empty">None</span>
													)}
												</div>
											</div>
										) : null}
									</div>
								);
							})}
						</div>
					</div>
				)}
			</div>

			{/* --- Searchable Wrestler Picker Modal --- */}
			{pickerWeightClass ? (
				<div
					className="lineup-modal-backdrop"
					onClick={() => {
						setPickerWeightClass(null);
						setPickerSearch("");
					}}
				>
					<div className="lineup-modal" onClick={(clickEvent) => clickEvent.stopPropagation()}>
						<div className="lineup-modal-header">
							<h2 className="lineup-modal-title">Select Wrestler — {pickerWeightClass} LBS</h2>
							<button
								type="button"
								className="lineup-modal-close"
								aria-label="Close modal"
								onClick={() => {
									setPickerWeightClass(null);
									setPickerSearch("");
								}}
							>
								×
							</button>
						</div>

						<div className="lineup-modal-search-bar">
							<input
								type="text"
								className="lineup-modal-search-input"
								placeholder="Search Fort Mill wrestlers by name..."
								value={pickerSearch}
								onChange={(changeEvent) => setPickerSearch(changeEvent.target.value)}
								autoFocus
							/>
							{selectedLineup[pickerWeightClass] ? (
								<button
									type="button"
									className="lineup-btn lineup-btn-ghost"
									onClick={() => handleSelectWrestler(pickerWeightClass, "")}
								>
									Set Open / Clear
								</button>
							) : null}
						</div>

						<div className="lineup-modal-body">
							{weightClassCandidates.length > 0 ? (
								<div>
									<h3 className="lineup-modal-group-title">
										{pickerWeightClass} lbs Varsity Candidates ({seasonName})
									</h3>
									<div className="lineup-modal-list">
										{weightClassCandidates.map((wrestlerItem) => {
											const stats = wrestlerItem.seasonWeightStats[pickerWeightClass];
											const currentSlot = assignedWeightByWrestlerId[wrestlerItem.id];
											const isCurrentSlotSelected = currentSlot === pickerWeightClass;

											return (
												<button
													key={wrestlerItem.id}
													type="button"
													className={`lineup-modal-option ${isCurrentSlotSelected ? "is-selected" : ""}`}
													onClick={() => handleSelectWrestler(pickerWeightClass, wrestlerItem.id)}
												>
													<div className="lineup-modal-option-main">
														<span className="lineup-modal-option-name">{wrestlerItem.name}</span>
														<span className="lineup-modal-option-sub">
															Grade: {wrestlerItem.grade || "—"} • Career: {wrestlerItem.careerWins}-{wrestlerItem.careerLosses} • Season: {wrestlerItem.seasonWins || 0}-{wrestlerItem.seasonLosses || 0} • In-State: {wrestlerItem.inStateWins || 0}-{wrestlerItem.inStateLosses || 0} • {pickerWeightClass} lbs: {stats.wins}-{stats.losses}
														</span>
													</div>
													<div className="lineup-modal-option-tags">
														<span className="lineup-modal-tag points">{stats.points} pts</span>
														{currentSlot && !isCurrentSlotSelected ? (
															<span className="lineup-modal-tag assigned">At {currentSlot} lbs</span>
														) : null}
													</div>
												</button>
											);
										})}
									</div>
								</div>
							) : null}

							<div>
								<h3 className="lineup-modal-group-title">
									{weightClassCandidates.length > 0 ? "All Other Fort Mill Wrestlers (This & Last Season)" : "Fort Mill Wrestlers (This & Last Season)"}
								</h3>
								{otherEligibleWrestlers.length === 0 ? (
									<span className="seeding-empty">No matching wrestlers found.</span>
								) : (
									<div className="lineup-modal-list">
										{otherEligibleWrestlers.map((wrestlerItem) => {
											const currentSlot = assignedWeightByWrestlerId[wrestlerItem.id];
											const isCurrentSlotSelected = currentSlot === pickerWeightClass;

											return (
												<button
													key={wrestlerItem.id}
													type="button"
													className={`lineup-modal-option ${isCurrentSlotSelected ? "is-selected" : ""}`}
													onClick={() => handleSelectWrestler(pickerWeightClass, wrestlerItem.id)}
												>
													<div className="lineup-modal-option-main">
														<span className="lineup-modal-option-name">{wrestlerItem.name}</span>
														<span className="lineup-modal-option-sub">
															Grade: {wrestlerItem.grade || "—"} • Career: {wrestlerItem.careerWins}-{wrestlerItem.careerLosses} • Season: {wrestlerItem.seasonWins || 0}-{wrestlerItem.seasonLosses || 0} • In-State: {wrestlerItem.inStateWins || 0}-{wrestlerItem.inStateLosses || 0}{wrestlerItem.lastWeightClass ? ` • Last Wt: ${wrestlerItem.lastWeightClass}` : ""}
														</span>
													</div>
													<div className="lineup-modal-option-tags">
														{!wrestlerItem.wrestledCurrentSeason ? (
															<span className="lineup-modal-tag">Last Season</span>
														) : null}
														{wrestlerItem.rating ? (
															<span className="lineup-modal-tag">Glicko {wrestlerItem.rating}</span>
														) : null}
														{currentSlot && !isCurrentSlotSelected ? (
															<span className="lineup-modal-tag assigned">At {currentSlot} lbs</span>
														) : null}
													</div>
												</button>
											);
										})}
									</div>
								)}
							</div>
						</div>
					</div>
				</div>
			) : null}

			{/* --- Searchable Event Team Picker Modal --- */}
			{isTeamModalOpen ? (
				<div
					className="lineup-modal-backdrop"
					onClick={() => {
						if (!isGeneratingMatchUps) {
							setIsTeamModalOpen(false);
							setTeamPickerSearch("");
						}
					}}
				>
					<div className="lineup-modal team-picker-modal" onClick={(clickEvent) => clickEvent.stopPropagation()}>
						<div className="lineup-modal-header">
							<h2 className="lineup-modal-title">Select Event Teams</h2>
							<button
								type="button"
								className="lineup-modal-close"
								aria-label="Close modal"
								disabled={isGeneratingMatchUps}
								onClick={() => {
									setIsTeamModalOpen(false);
									setTeamPickerSearch("");
								}}
							>
								×
							</button>
						</div>

						<div className="lineup-modal-search-bar">
							<input
								type="text"
								className="lineup-modal-search-input"
								placeholder="Search schools by name, classification, or region..."
								value={teamPickerSearch}
								onChange={(changeEvent) => setTeamPickerSearch(changeEvent.target.value)}
								autoFocus
							/>
							{draftTeamIds.length > 0 ? (
								<button
									type="button"
									className="lineup-btn lineup-btn-ghost"
									onClick={() => setDraftTeamIds([])}
								>
									Clear Selection
								</button>
							) : null}
						</div>

						<div className="lineup-modal-body">
							{filteredSchoolGroups.length === 0 ? (
								<span className="seeding-empty">No matching schools found.</span>
							) : (
								filteredSchoolGroups.map((groupItem) => {
									const draftSet = new Set(draftTeamIds);
									const allGroupSelected = groupItem.schools.length > 0
										&& groupItem.schools.every((schoolItem) => draftSet.has(String(schoolItem.id)));

									return (
										<div key={groupItem.name} className="team-picker-group">
											<div className="team-picker-group-header">
												<h3 className="lineup-modal-group-title">{groupItem.name}</h3>
												<button
													type="button"
													className="team-picker-group-toggle"
													onClick={() => handleToggleDraftGroup(groupItem.schools)}
												>
													{allGroupSelected ? "Deselect All" : "Select All"}
												</button>
											</div>
											<div className="team-picker-options-grid">
												{groupItem.schools.map((schoolItem) => {
													const schoolIdStr = String(schoolItem.id);
													const isChecked = draftSet.has(schoolIdStr);
													return (
														<label
															key={schoolIdStr}
															className={`team-picker-option ${isChecked ? "is-checked" : ""}`}
														>
															<input
																type="checkbox"
																checked={isChecked}
																onChange={() => handleToggleDraftTeam(schoolIdStr)}
															/>
															<span className="team-picker-option-name">{schoolItem.name}</span>
														</label>
													);
												})}
											</div>
										</div>
									);
								})
							)}
						</div>

						<div className="lineup-modal-footer">
							<span className="team-picker-count">
								{draftTeamIds.length} team{draftTeamIds.length === 1 ? "" : "s"} selected
							</span>
							<div className="lineup-modal-footer-actions">
								<button
									type="button"
									className="lineup-btn lineup-btn-ghost"
									disabled={isGeneratingMatchUps}
									onClick={() => {
										setIsTeamModalOpen(false);
										setTeamPickerSearch("");
									}}
								>
									Cancel
								</button>
								<button
									type="button"
									className="lineup-btn lineup-btn-primary"
									disabled={isGeneratingMatchUps}
									onClick={() => fetchMatchUpsForTeams(draftTeamIds, true)}
								>
									{isGeneratingMatchUps ? "Generating..." : "Generate Match-Ups"}
								</button>
							</div>
						</div>
					</div>
				</div>
			) : null}
		</div>
	);
};

ReactDOM.createRoot(document.getElementById("root") || document.createElement("div")).render(<TournamentLineup />);
