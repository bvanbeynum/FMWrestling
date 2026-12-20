import React, { useEffect, useState } from "react";
import ReactDOM from "react-dom/client";
import Nav from "./nav.jsx";
import { getNameDiffNodes } from "./include/nameDiff.jsx";
import "./include/index.css";
import "./include/newwrestler.css";


const NewWrestlerManagement = () => {
	const [ timespanDays, setTimespanDays ] = useState(3);
	const [ newWrestlers, setNewWrestlers ] = useState([]);
	const [ existingDuplicates, setExistingDuplicates ] = useState([]);
	const [ loggedInUser, setLoggedInUser ] = useState(null);
	const [ isLoading, setIsLoading ] = useState(true);
	const [ errorMessage, setErrorMessage ] = useState("");
	
	// Map of groupId -> primary wrestler record object
	const [ primarySelections, setPrimarySelections ] = useState({});
	// Map of groupId -> array of selected duplicate wrestler record objects
	const [ duplicateSelections, setDuplicateSelections ] = useState({});
	// Set of groupIds currently saving
	const [ submittingGroupIds, setSubmittingGroupIds ] = useState(new Set());

	const getGroupId = (groupItem) => String(groupItem.groupId || groupItem.sqlId);

	const fetchNewWrestlersData = async (currentTimespan) => {
		setIsLoading(true);
		setErrorMessage("");
		try {
			const fetchResponse = await fetch(`/api/newwrestlerload?timespan=${ currentTimespan }`);
			const responseData = await fetchResponse.json();

			if (responseData.error) {
				setErrorMessage(responseData.error);
			}
			else {
				const loadedGroups = responseData.newWrestlers || [];
				setLoggedInUser(responseData.loggedInUser || null);
				setNewWrestlers(loadedGroups);
				setExistingDuplicates(responseData.existingDuplicates || []);

				// Pre-select the recommended primary candidate for each group
				const initialPrimaryMap = {};
				const initialDuplicateMap = {};

				loadedGroups.forEach(groupItem => {
					const groupId = getGroupId(groupItem);
					const groupCandidates = Array.isArray(groupItem.candidates) ? groupItem.candidates : [];
					const recommendedPrimary = groupCandidates.find(candidate => candidate.sqlId === groupItem.recommendedPrimarySqlId)
						|| groupCandidates[0]
						|| null;

					initialPrimaryMap[groupId] = recommendedPrimary;
					initialDuplicateMap[groupId] = [];
				});

				setPrimarySelections(initialPrimaryMap);
				setDuplicateSelections(initialDuplicateMap);
			}
		}
		catch (error) {
			setErrorMessage(error.message || "Failed to load new wrestlers data");
		}
		finally {
			setIsLoading(false);
		}
	};

	useEffect(() => {
		fetchNewWrestlersData(timespanDays);
	}, [ timespanDays ]);

	const handlePrimaryChange = (groupId, candidateRecord) => {
		setPrimarySelections(previousState => ({
			...previousState,
			[groupId]: candidateRecord
		}));

		// If the chosen primary was previously checked as a duplicate, remove it from selected duplicates
		setDuplicateSelections(previousState => {
			const currentDuplicates = previousState[groupId] || [];
			const filteredDuplicates = currentDuplicates.filter(item => item.sqlId !== candidateRecord.sqlId);
			return {
				...previousState,
				[groupId]: filteredDuplicates
			};
		});
	};

	const handleDuplicateToggle = (groupId, candidateRecord, isChecked) => {
		setDuplicateSelections(previousState => {
			const currentDuplicates = previousState[groupId] || [];
			let updatedDuplicates = [];

			if (isChecked) {
				if (!currentDuplicates.some(item => item.sqlId === candidateRecord.sqlId)) {
					updatedDuplicates = [ ...currentDuplicates, candidateRecord ];
				}
				else {
					updatedDuplicates = currentDuplicates;
				}
			}
			else {
				updatedDuplicates = currentDuplicates.filter(item => item.sqlId !== candidateRecord.sqlId);
			}

			return {
				...previousState,
				[groupId]: updatedDuplicates
			};
		});
	};

	const handleSubmitDuplicateGroup = async (groupId) => {
		const targetPrimary = primarySelections[groupId];
		const targetDuplicates = duplicateSelections[groupId] || [];

		if (!targetPrimary) {
			alert("Please select a primary wrestler before submitting.");
			return;
		}

		if (targetDuplicates.length === 0) {
			alert("Please select at least one duplicate wrestler to link.");
			return;
		}

		const cleanPrimary = {
			id: targetPrimary.id,
			sqlId: targetPrimary.sqlId,
			lastTeam: targetPrimary.lastTeam || "",
			name: targetPrimary.name
		};

		const cleanDuplicates = targetDuplicates.map(duplicate => ({
			id: duplicate.id,
			sqlId: duplicate.sqlId,
			lastTeam: duplicate.lastTeam || "",
			name: duplicate.name
		}));

		// Optimistic UI update: Immediately mark card as submitted / greyed out
		setNewWrestlers(previousList => previousList.map(groupItem => {
			if (getGroupId(groupItem) === groupId) {
				return { ...groupItem, isSubmitted: true };
			}
			return groupItem;
		}));

		setSubmittingGroupIds(previousState => new Set(previousState).add(groupId));

		try {
			const savePayload = {
				status: "pending",
				primary: cleanPrimary,
				duplicates: cleanDuplicates
			};

			const saveResponse = await fetch("/api/newwrestlersave", {
				method: "POST",
				headers: { "Content-Type": "application/json" },
				body: JSON.stringify(savePayload)
			});

			const saveResultData = await saveResponse.json();

			if (saveResultData.error) {
				// Revert optimistic update on error
				setNewWrestlers(previousList => previousList.map(groupItem => {
					if (getGroupId(groupItem) === groupId) {
						return { ...groupItem, isSubmitted: false };
					}
					return groupItem;
				}));
				alert(`Failed to save duplicate group: ${ saveResultData.error }`);
			}
			else {
				const newlySavedRecord = saveResultData.duplicate || {
					id: saveResultData.id,
					primary: cleanPrimary,
					duplicates: cleanDuplicates
				};

				setExistingDuplicates(previousList => [ newlySavedRecord, ...previousList ]);
			}
		}
		catch (error) {
			// Revert optimistic update on exception
			setNewWrestlers(previousList => previousList.map(groupItem => {
				if (getGroupId(groupItem) === groupId) {
					return { ...groupItem, isSubmitted: false };
				}
				return groupItem;
			}));
			alert(`Error saving duplicate group: ${ error.message }`);
		}
		finally {
			setSubmittingGroupIds(previousState => {
				const nextState = new Set(previousState);
				nextState.delete(groupId);
				return nextState;
			});
		}
	};

	const formatShortDate = (dateInput) => {
		if (!dateInput) return "—";
		const dateObject = new Date(dateInput);
		if (isNaN(dateObject.getTime())) return "—";
		const month = String(dateObject.getMonth() + 1).padStart(2, "0");
		const day = String(dateObject.getDate()).padStart(2, "0");
		const shortYear = String(dateObject.getFullYear()).slice(-2);
		return `${ month }/${ day }/${ shortYear }`;
	};

	const formatGlicko = (rating, deviation) => {
		if (typeof rating !== "number" || isNaN(rating)) return "—";
		const roundedRating = Math.round(rating);
		if (typeof deviation === "number" && !isNaN(deviation)) {
			return `${ roundedRating } ±${ Math.round(deviation) }`;
		}
		return String(roundedRating);
	};

	const isUserAuthorized = loggedInUser && loggedInUser.privileges && (
		loggedInUser.privileges.some(privilegeItem => privilegeItem.token === "dataManage" || privilegeItem.name === "dataManage") ||
		loggedInUser.privileges.includes("dataManage")
	);

	const submittedCount = newWrestlers.filter(groupItem => groupItem.isSubmitted).length;

	return (
		<div className="page">
			<Nav loggedInUser={ loggedInUser } />

			<div style={{ minWidth: 0 }}>
				{ isLoading ? (
					<div className="pageLoading">
						<img src="/media/wrestlingloading.gif" alt="Loading..." />
					</div>
				) : !isUserAuthorized ? (
					<div className="noAccess">
						<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 -960 960 960"><path d="M480-80q-83 0-156-31.5T197-197q-54-54-85.5-127T80-480q0-83 31.5-156T197-763q54-54 127-85.5T480-880q83 0 156 31.5T763-763q54 54 85.5 127T880-480q0 83-31.5 156T763-197q-54 54-127 85.5T480-80Zm0-80q54 0 104-17.5t92-50.5L228-676q-33 42-50.5 92T160-480q0 134 93 227t227 93Zm252-124q33-42 50.5-92T800-480q0-134-93-227t-227-93q-54 0-104 17.5T284-732l448 448Z"/></svg>
						<a>Unauthorized Access</a>
					</div>
				) : (
					<div className="newwrestler-container compact-review">
						{/* Compact Page Header */}
						<header className="review-page-header">
							<div className="review-header-title-group">
								<h1 className="page-title">New Wrestler</h1>
								{ newWrestlers.length > 0 && (
									<span className="review-progress-summary">
										{ newWrestlers.length } groups • { submittedCount } submitted
									</span>
								)}
							</div>

							<div className="timespan-selector-wrapper">
								<label htmlFor="timespanSelect" className="timespan-selector-label">Timespan:</label>
								<select
									id="timespanSelect"
									className="timespan-dropdown-select"
									value={ timespanDays }
									onChange={ (eventObject) => setTimespanDays(parseInt(eventObject.target.value, 10)) }
								>
									<option value={ 3 }>3 Days</option>
									<option value={ 7 }>7 Days</option>
									<option value={ 14 }>14 Days</option>
									<option value={ 30 }>30 Days</option>
								</select>
							</div>
						</header>

						{ errorMessage && (
							<div className="no-records-message" style={{ color: "#dc2626", backgroundColor: "#fee2e2", border: "1px solid #fca5a5", borderRadius: "4px", marginBottom: "12px" }}>
								{ errorMessage }
							</div>
						)}

						{/* New Wrestlers List */}
						{ newWrestlers.length === 0 ? (
							<div className="no-records-message">No new wrestlers added in the selected timespan ({ timespanDays } days).</div>
						) : (
							<div className="new-wrestlers-list">
								{ newWrestlers.map((groupItem) => {
									const groupId = getGroupId(groupItem);
									const isGroupSubmitted = groupItem.isSubmitted;
									const isSubmittingCurrentGroup = submittingGroupIds.has(groupId);
									const allGroupCandidates = Array.isArray(groupItem.candidates) ? groupItem.candidates : [];

									const selectedPrimary = primarySelections[groupId] || null;
									const selectedDuplicates = duplicateSelections[groupId] || [];

									const activePrimaryCandidate = selectedPrimary || allGroupCandidates[0] || null;
									const activePrimaryWrestlerName = activePrimaryCandidate?.name || "";

									const maxEventCount = Math.max(0, ...allGroupCandidates.map(candidate => candidate.eventCount || 0));
									const numericDeviations = allGroupCandidates
										.map(candidate => candidate.deviation)
										.filter(value => typeof value === "number" && !Number.isNaN(value));
									const minDeviation = numericDeviations.length > 0 ? Math.min(...numericDeviations) : null;

									const latestEventName = groupItem.lastEvent?.name || "";
									const latestEventState = String(groupItem.lastEvent?.state || "").trim().toUpperCase();
									const latestEventDate = groupItem.lastEvent?.date ? formatShortDate(groupItem.lastEvent.date) : "";
									const submitDisabled = isGroupSubmitted || isSubmittingCurrentGroup || !selectedPrimary || selectedDuplicates.length === 0;
									const submitLabel = isGroupSubmitted
										? "Saved"
										: isSubmittingCurrentGroup
											? "Saving..."
											: selectedDuplicates.length > 0
												? `Submit (${ selectedDuplicates.length })`
												: "Submit";

									return (
										<div
											key={ groupId }
											className={`wrestler-duplicate-group-card ${ isGroupSubmitted ? "submitted-card" : "" }`}
										>
											{/* Single-line Card Header */}
											<div className="group-card-header">
												<div className="group-header-meta">
													{ latestEventState && (
														<span className="group-header-state">{ latestEventState }</span>
													)}
													<span className="group-header-team">{ groupItem.lastTeam || "No Team" }</span>
													{ latestEventName && (
														<>
															<span className="group-header-sep">•</span>
															<span className="group-header-event">
																{ latestEventName }{ latestEventDate && latestEventDate !== "—" ? ` (${ latestEventDate })` : "" }
															</span>
														</>
													)}
													<span className="group-header-sep">•</span>
													<span className="group-header-created">Added { formatShortDate(groupItem.created) }</span>
												</div>

												<div className="group-header-badges">
													{ groupItem.newWrestlerCount > 1 && (
														<span className="multi-new-badge">{ groupItem.newWrestlerCount } New</span>
													)}
													{ isGroupSubmitted && (
														<span className="submitted-status-badge">Saved</span>
													)}
												</div>
											</div>

											{/* Desktop Candidate Table */}
											<table className="candidate-matrix-table desktop-only">
												<thead>
													<tr>
														<th className="col-control" title="Primary">P</th>
														<th className="col-control" title="Duplicate">D</th>
														<th>Wrestler</th>
														<th>Team</th>
														<th className="col-num">Events</th>
														<th className="col-num">Glicko</th>
														<th className="col-date">Created</th>
														<th className="col-id">ID</th>
													</tr>
												</thead>
												<tbody>
													{ allGroupCandidates.map((wrestlerCandidate) => {
														const isCurrentPrimary = Boolean(selectedPrimary && selectedPrimary.sqlId === wrestlerCandidate.sqlId);
														const isCurrentDuplicate = Boolean(selectedDuplicates && selectedDuplicates.some(dup => dup.sqlId === wrestlerCandidate.sqlId));
														const { candidateHighlightedName } = getNameDiffNodes(activePrimaryWrestlerName, wrestlerCandidate.name);
														const eventCountValue = wrestlerCandidate.eventCount ?? 0;
														const isBestEvents = maxEventCount > 0 && eventCountValue === maxEventCount;
														const isBestDeviation = minDeviation !== null && wrestlerCandidate.deviation === minDeviation;
														const rowClassName = isCurrentPrimary
															? "primary-selected-row"
															: isCurrentDuplicate
																? "duplicate-selected-row"
																: "";

														return (
															<tr
																key={ wrestlerCandidate.sqlId }
																className={ rowClassName }
															>
																<td className="col-control">
																	<label className="cell-control-label" title="Select as primary">
																		<input
																			type="radio"
																			name={`primary_radio_${ groupId }`}
																			checked={ isCurrentPrimary }
																			disabled={ isGroupSubmitted }
																			onChange={ () => handlePrimaryChange(groupId, wrestlerCandidate) }
																		/>
																	</label>
																</td>
																<td className="col-control">
																	<label className="cell-control-label" title="Mark as duplicate">
																		<input
																			type="checkbox"
																			checked={ isCurrentDuplicate }
																			disabled={ isGroupSubmitted || isCurrentPrimary }
																			onChange={ (eventObject) => handleDuplicateToggle(groupId, wrestlerCandidate, eventObject.target.checked) }
																		/>
																	</label>
																</td>
																<td className="col-name">
																	<a
																		href={`/portal/wrestlerreport.html?sqlid=${ wrestlerCandidate.sqlId }`}
																		target="_blank"
																		rel="noreferrer"
																		className="wrestler-link"
																	>
																		{ candidateHighlightedName }
																	</a>
																	{ wrestlerCandidate.isNew && (
																		<span className="new-pill">New</span>
																	)}
																	{ !isGroupSubmitted && wrestlerCandidate.isAlreadySaved && (
																		<span className="pending-pill">Pending</span>
																	)}
																</td>
																<td>{ wrestlerCandidate.lastTeam || "—" }</td>
																<td className={`col-num ${ isBestEvents ? "metric-best" : "" }`}>
																	{ eventCountValue }
																</td>
																<td className={`col-num ${ isBestDeviation ? "metric-best" : "" }`}>
																	{ formatGlicko(wrestlerCandidate.rating, wrestlerCandidate.deviation) }
																</td>
																<td className="col-date">{ formatShortDate(wrestlerCandidate.created) }</td>
																<td className="col-id">{ wrestlerCandidate.sqlId }</td>
															</tr>
														);
													})}
												</tbody>
											</table>

											{/* Mobile Compact Candidate Rows */}
											<div className="candidate-rows-list mobile-only">
												{ allGroupCandidates.map((wrestlerCandidate) => {
													const isCurrentPrimary = Boolean(selectedPrimary && selectedPrimary.sqlId === wrestlerCandidate.sqlId);
													const isCurrentDuplicate = Boolean(selectedDuplicates && selectedDuplicates.some(dup => dup.sqlId === wrestlerCandidate.sqlId));
													const { candidateHighlightedName } = getNameDiffNodes(activePrimaryWrestlerName, wrestlerCandidate.name);
													const eventCountValue = wrestlerCandidate.eventCount ?? 0;
													const isBestEvents = maxEventCount > 0 && eventCountValue === maxEventCount;
													const isBestDeviation = minDeviation !== null && wrestlerCandidate.deviation === minDeviation;
													const rowClassName = isCurrentPrimary
														? "primary-selected-row"
														: isCurrentDuplicate
															? "duplicate-selected-row"
															: "";

													return (
														<div
															key={ wrestlerCandidate.sqlId }
															className={`candidate-mobile-row ${ rowClassName }`}
														>
															<div className="mobile-row-controls">
																<label className="mobile-control-pill" title="Primary">
																	<input
																		type="radio"
																		name={`primary_radio_mobile_${ groupId }`}
																		checked={ isCurrentPrimary }
																		disabled={ isGroupSubmitted }
																		onChange={ () => handlePrimaryChange(groupId, wrestlerCandidate) }
																	/>
																	<span>P</span>
																</label>

																<label className="mobile-control-pill" title="Duplicate">
																	<input
																		type="checkbox"
																		checked={ isCurrentDuplicate }
																		disabled={ isGroupSubmitted || isCurrentPrimary }
																		onChange={ (eventObject) => handleDuplicateToggle(groupId, wrestlerCandidate, eventObject.target.checked) }
																	/>
																	<span>D</span>
																</label>
															</div>

															<div className="mobile-row-body">
																<div className="mobile-row-name">
																	<a
																		href={`/portal/wrestlerreport.html?sqlid=${ wrestlerCandidate.sqlId }`}
																		target="_blank"
																		rel="noreferrer"
																		className="wrestler-link"
																	>
																		{ candidateHighlightedName }
																	</a>
																	{ wrestlerCandidate.isNew && (
																		<span className="new-pill">New</span>
																	)}
																	{ !isGroupSubmitted && wrestlerCandidate.isAlreadySaved && (
																		<span className="pending-pill">Pending</span>
																	)}
																</div>
																<div className="mobile-row-meta">
																	<span>{ wrestlerCandidate.lastTeam || "No Team" }</span>
																	<span> • </span>
																	<span className={ isBestEvents ? "metric-best" : "" }>{ eventCountValue } ev</span>
																	<span> • </span>
																	<span className={ isBestDeviation ? "metric-best" : "" }>{ formatGlicko(wrestlerCandidate.rating, wrestlerCandidate.deviation) }</span>
																	<span> • </span>
																	<span>{ formatShortDate(wrestlerCandidate.created) }</span>
																	<span> • </span>
																	<span>#{ wrestlerCandidate.sqlId }</span>
																</div>
															</div>
														</div>
													);
												})}
											</div>

											{/* Action Footer (left-aligned below P/D columns on desktop) */}
											<div className="submit-actions-row">
												<button
													type="button"
													className="button-submit-duplicate"
													disabled={ submitDisabled }
													onClick={ () => handleSubmitDuplicateGroup(groupId) }
												>
													{ submitLabel }
												</button>
											</div>
										</div>
									);
								})}
							</div>
						)}
					</div>
				)}
			</div>
		</div>
	);
};

const rootElement = document.getElementById("root");
if (rootElement) {
	const reactRoot = ReactDOM.createRoot(rootElement);
	reactRoot.render(<NewWrestlerManagement />);
}

export default NewWrestlerManagement;
