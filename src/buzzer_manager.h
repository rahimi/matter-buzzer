/*
 * Copyright (c) 2024 Nordic Semiconductor ASA
 *
 * SPDX-License-Identifier: LicenseRef-Nordic-5-Clause
 */

#pragma once

#include <app/clusters/door-lock-server/door-lock-server.h>
#include <app/data-model/Nullable.h>
#include <lib/core/DataModelTypes.h>

#include <zephyr/kernel.h>

/**
 * @brief Drives the door opener for a limited time.
 *
 * Unlock() switches the opener on, and a kernel timer switches it off again
 * after CONFIG_BUZZER_ACTIVATION_DURATION_MS. The timer handler writes the pin
 * itself, in the interrupt, so a blocked or crashed thread cannot keep the
 * opener on.
 *
 * All functions may be called from any thread.
 */
class BuzzerManager {
public:
	using OperationSource = chip::app::Clusters::DoorLock::OperationSourceEnum;

	/** What caused a change, in the form the LockOperation event needs. */
	struct Operation {
		OperationSource mSource = OperationSource::kUnspecified;
		/* Only known, and required, for OperationSource::kRemote. */
		chip::app::DataModel::Nullable<chip::FabricIndex> mFabricIndex;
		chip::app::DataModel::Nullable<chip::NodeId> mNodeId;
	};

	struct State {
		bool mActive = false;
		/** The operation that led to mActive. */
		Operation mOperation;
	};

	/** Called after every change, possibly from an interrupt. */
	using StateChangeCallback = void (*)();

	/**
	 * @brief Configure the output (inactive).
	 *
	 * @return 0 on success, negative errno otherwise.
	 */
	int Init(StateChangeCallback callback);

	/**
	 * @brief Switch the opener on for the configured time.
	 *
	 * Ignored while it is on already: repeated commands do not extend the
	 * time.
	 *
	 * @return false if the output is not usable.
	 */
	bool Unlock(const Operation &operation);

	/** @brief Switch the opener off now. */
	void Lock(const Operation &operation);

	State GetState() const;
	bool IsActive() const { return GetState().mActive; }

private:
	friend BuzzerManager &BuzzerMgr();

	static void TimerExpired(k_timer *timer);

	mutable k_spinlock mLock = {};
	k_timer mTimer = {};
	State mState;
	StateChangeCallback mCallback = nullptr;
	bool mReady = false;

	static BuzzerManager sBuzzer;
};

inline BuzzerManager &BuzzerMgr()
{
	return BuzzerManager::sBuzzer;
}
