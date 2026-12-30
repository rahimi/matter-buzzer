/*
 * Copyright (c) 2024 Nordic Semiconductor ASA
 *
 * SPDX-License-Identifier: LicenseRef-Nordic-5-Clause
 */

#include "app_task.h"

#include "battery_monitor.h"
#include "buzzer_manager.h"
#include "diagnostics.h"
#include "endpoints.h"
#include "matter_work.h"
#include "ota.h"
#include "recovery.h"
#include "ring_sensor.h"

#include "app/matter_init.h"
#include "app/task_executor.h"
#include "clusters/identify.h"

#include <app-common/zap-generated/attributes/Accessors.h>
#include <app/clusters/door-lock-server/door-lock-server.h>

#include <zephyr/logging/log.h>

#include <cstdlib>

LOG_MODULE_DECLARE(app, CONFIG_CHIP_APP_LOG_LEVEL);

using namespace ::chip;
using namespace ::chip::app;
using namespace ::chip::DeviceLayer;

namespace
{
Nrf::Matter::IdentifyCluster sIdentifyClusterBuzzer(kBuzzerEndpointId, false, nullptr);
Nrf::Matter::IdentifyCluster sIdentifyClusterRingSensor(kRingSensorEndpointId, false, nullptr);

MatterWork sPublishLockStateWork(AppTask::PublishLockState);

constexpr int32_t kBatteryLogStepMv = 20;
constexpr int32_t kBatteryLevelHysteresisMv = 50;

k_timer sBatteryTimer;
bool sBatteryInitialized;

#define APPLICATION_BUTTON_MASK DK_BTN2_MSK
} /* namespace */

void AppTask::ButtonEventHandler(Nrf::ButtonState state, Nrf::ButtonMask hasChanged)
{
	if ((APPLICATION_BUTTON_MASK & hasChanged) & state) {
		Nrf::PostTask([] { ToggleBuzzer(); });
	}
}

void AppTask::ToggleBuzzer()
{
	BuzzerManager::Operation operation;

	operation.mSource = BuzzerManager::OperationSource::kButton;

	if (BuzzerMgr().IsActive()) {
		BuzzerMgr().Lock(operation);
	} else {
		BuzzerMgr().Unlock(operation);
	}
}

void AppTask::PublishLockState()
{
	using Clusters::DoorLock::DlLockState;

	const BuzzerManager::State state = BuzzerMgr().GetState();
	const DlLockState newState = state.mActive ? DlLockState::kUnlocked : DlLockState::kLocked;

	DataModel::Nullable<DlLockState> currentState;
	Clusters::DoorLock::Attributes::LockState::Get(kBuzzerEndpointId, currentState);

	if (!currentState.IsNull() && currentState.Value() == newState) {
		return;
	}

	bool success;

	if (currentState.IsNull()) {
		/* The first value after boot is not an operation, so no event. */
		success = DoorLockServer::Instance().SetLockState(kBuzzerEndpointId, newState);
	} else {
		success = DoorLockServer::Instance().SetLockState(
			kBuzzerEndpointId, newState, state.mOperation.mSource, DataModel::NullNullable,
			DataModel::NullNullable, state.mOperation.mFabricIndex, state.mOperation.mNodeId);
	}

	if (success) {
		LOG_INF("Lock state: %s", state.mActive ? "UNLOCKED" : "LOCKED");
	} else {
		LOG_ERR("Failed to update the LockState attribute");
	}
}

void AppTask::InitBatteryMonitoring()
{
	const int ret = BatteryMonitorInit();

	if (ret != 0) {
		LOG_ERR("Failed to initialize battery monitoring: %d", ret);
		return;
	}

	/* The first reading is taken once the device has attached and the cell has
	 * recovered from that, see MatterEventHandler(). This is the fallback for a
	 * device that does not attach. */
	k_timer_init(
		&sBatteryTimer, [](k_timer *) { Nrf::PostTask([] { MeasureBattery(); }); }, nullptr);
	k_timer_start(&sBatteryTimer, K_SECONDS(CONFIG_BATTERY_FIRST_READING_FALLBACK_S),
		      K_MSEC(CONFIG_BATTERY_CHECK_INTERVAL_MS));

	sBatteryInitialized = true;
}

void AppTask::MatterEventHandler(const ChipDeviceEvent *event, intptr_t)
{
	static bool sAttachedBefore;

	if (event->Type == DeviceEventType::kThreadConnectivityChange &&
	    event->ThreadConnectivityChange.Result == kConnectivity_Established && !sAttachedBefore) {
		sAttachedBefore = true;
		if (sBatteryInitialized) {
			k_timer_start(&sBatteryTimer, K_SECONDS(CONFIG_BATTERY_SETTLE_TIME_S),
				      K_MSEC(CONFIG_BATTERY_CHECK_INTERVAL_MS));
		}
	}
}

/* Application thread, because the measurement takes a while. */
void AppTask::MeasureBattery()
{
	const int32_t voltageMv = BatteryReadVoltageMv();

	if (voltageMv >= 0) {
		Diagnostics::SetBatteryMv(voltageMv);
	}

	CHIP_ERROR err = SystemLayer().ScheduleLambda([voltageMv] {
		PublishBattery(voltageMv);
		Diagnostics::SampleLink();
	});

	if (err != CHIP_NO_ERROR) {
		LOG_ERR("Failed to publish the battery reading: %" CHIP_ERROR_FORMAT, err.Format());
	}
}

/* Matter thread. */
void AppTask::PublishBattery(int32_t voltageMv)
{
	using namespace Clusters::PowerSource;
	using Protocols::InteractionModel::Status;

	const auto logOnFailure = [](Status status, const char *attributeName) {
		if (status != Status::Success) {
			LOG_ERR("Failed to update %s: %d", attributeName, to_underlying(status));
		}
	};

	if (voltageMv < 0) {
		/* Unknown is not the same as empty, so no 0 % here. */
		LOG_ERR("Battery measurement failed: %d", voltageMv);
		logOnFailure(Attributes::BatVoltage::SetNull(kPowerSourceEndpointId), "BatVoltage");
		logOnFailure(Attributes::BatPercentRemaining::SetNull(kPowerSourceEndpointId), "BatPercentRemaining");
		logOnFailure(Attributes::Status::Set(kPowerSourceEndpointId, PowerSourceStatusEnum::kUnspecified),
			     "Status");
		return;
	}

	const uint8_t percent = BatteryVoltageToMatterPercent(voltageMv);

	/* A level is left again only well above its threshold. Otherwise a
	 * voltage close to it would raise the same warning over and over. */
	static BatChargeLevelEnum level = BatChargeLevelEnum::kOk;
	const auto below = [voltageMv](int32_t thresholdMv, bool alreadyBelow) {
		return voltageMv < thresholdMv + (alreadyBelow ? kBatteryLevelHysteresisMv : 0);
	};

	if (below(CONFIG_BATTERY_CRITICAL_VOLTAGE_MV, level == BatChargeLevelEnum::kCritical)) {
		level = BatChargeLevelEnum::kCritical;
	} else if (below(CONFIG_BATTERY_WARNING_VOLTAGE_MV, level != BatChargeLevelEnum::kOk)) {
		level = BatChargeLevelEnum::kWarning;
	} else {
		level = BatChargeLevelEnum::kOk;
	}

	/* Not every reading: within days those would push everything else out of
	 * the log that a controller can read. */
	static int32_t sLoggedMv;

	if (std::abs(voltageMv - sLoggedMv) >= kBatteryLogStepMv) {
		LOG_INF("Battery: %d mV, %u %%, level %u", voltageMv, percent / 2, to_underlying(level));
		sLoggedMv = voltageMv;
	}

	logOnFailure(Attributes::BatVoltage::Set(kPowerSourceEndpointId, static_cast<uint32_t>(voltageMv)),
		     "BatVoltage");
	logOnFailure(Attributes::BatPercentRemaining::Set(kPowerSourceEndpointId, percent), "BatPercentRemaining");
	logOnFailure(Attributes::BatChargeLevel::Set(kPowerSourceEndpointId, level), "BatChargeLevel");
	logOnFailure(Attributes::Status::Set(kPowerSourceEndpointId, PowerSourceStatusEnum::kActive), "Status");
	logOnFailure(Attributes::BatPresent::Set(kPowerSourceEndpointId, true), "BatPresent");
}

/* Matter thread, right after the server has started and before it handles the
 * first message. Nobody can read a default value that was never measured. */
CHIP_ERROR AppTask::OnServerReady()
{
	using namespace Clusters::PowerSource;

	PublishLockState();
	RingSensor::Publish();

	/* Unknown until the first measurement. */
	Attributes::BatVoltage::SetNull(kPowerSourceEndpointId);
	Attributes::BatPercentRemaining::SetNull(kPowerSourceEndpointId);
	Attributes::Status::Set(kPowerSourceEndpointId, PowerSourceStatusEnum::kActive);
	Attributes::BatPresent::Set(kPowerSourceEndpointId, true);

	ReturnErrorOnFailure(PlatformMgr().AddEventHandler(MatterEventHandler, 0));
	Recovery::Init();
	Ota::Init();

	return CHIP_NO_ERROR;
}

CHIP_ERROR AppTask::Init()
{
	/* First, because everything after this can fail. */
	if (BuzzerMgr().Init([] { sPublishLockStateWork.Submit(); }) != 0) {
		return CHIP_ERROR_INCORRECT_STATE;
	}

	/* Initialize Matter stack */
	ReturnErrorOnFailure(
		Nrf::Matter::PrepareServer(Nrf::Matter::InitData{ .mPostServerInitClbk = OnServerReady }));

	if (!Nrf::GetBoard().Init(ButtonEventHandler)) {
		LOG_ERR("User interface initialization failed.");
		return CHIP_ERROR_INCORRECT_STATE;
	}

	/* Register Matter event handler that controls the connectivity status LED */
	ReturnErrorOnFailure(Nrf::Matter::RegisterEventHandler(Nrf::Board::DefaultMatterEventHandler, 0));

	ReturnErrorOnFailure(sIdentifyClusterBuzzer.Init());
	ReturnErrorOnFailure(sIdentifyClusterRingSensor.Init());

	/* The device is still useful without these two, so failures are not fatal. */
	(void)RingSensor::Init();
	InitBatteryMonitoring();

	return Nrf::Matter::StartServer();
}

CHIP_ERROR AppTask::StartApp()
{
	ReturnErrorOnFailure(Init());

	while (true) {
		Nrf::DispatchNextTask();
	}

	return CHIP_NO_ERROR;
}
