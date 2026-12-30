/*
 * Copyright (c) 2024 Nordic Semiconductor ASA
 *
 * SPDX-License-Identifier: LicenseRef-Nordic-5-Clause
 */

#include "app_task.h"
#include "buzzer_manager.h"

#include <app-common/zap-generated/attributes/Accessors.h>
#include <app-common/zap-generated/ids/Clusters.h>
#include <app/ConcreteAttributePath.h>
#include <app/clusters/door-lock-server/door-lock-server.h>
#include <app/data-model/Nullable.h>
#include <lib/core/DataModelTypes.h>
#include <lib/support/CodeUtils.h>
#include <platform/CHIPDeviceLayer.h>

#include <zephyr/logging/log.h>
#include <zephyr/sys/util.h>

LOG_MODULE_DECLARE(app, CONFIG_CHIP_APP_LOG_LEVEL);

using namespace ::chip;
using namespace ::chip::app::Clusters;
using namespace ::chip::app::Clusters::DoorLock;
using ::chip::app::DataModel::Nullable;

void MatterPostAttributeChangeCallback(const chip::app::ConcreteAttributePath &attributePath, uint8_t type,
				       uint16_t size, uint8_t *value)
{
	VerifyOrReturn(attributePath.mClusterId == DoorLock::Id);

	/* No attribute change handling needed for simple buzzer */
}

/*
 * Door Lock cluster callbacks - simplified for buzzer use case.
 * Minimal user support (1 dummy user) to satisfy Apple Home requirements.
 * No actual credential management - just unlock triggers buzzer.
 */

/* Single dummy user for Apple Home compatibility */
static constexpr uint16_t kMaxUsers = 1;
static constexpr char kDummyUserName[] = "Buzzer";

/* The attribute counts in whole seconds. */
static constexpr uint32_t kAutoRelockTimeS = DIV_ROUND_UP(CONFIG_BUZZER_ACTIVATION_DURATION_MS, 1000);

bool emberAfPluginDoorLockGetUser(EndpointId endpointId, uint16_t userIndex, EmberAfPluginDoorLockUserInfo &user)
{
	/* Support user index 1 only (indices are 1-based) */
	if (userIndex != 1) {
		return false;
	}

	/* Return a dummy user that's always "occupied" with unrestricted access */
	user.userStatus = UserStatusEnum::kOccupiedEnabled;
	user.userType = UserTypeEnum::kUnrestrictedUser;
	user.credentialRule = CredentialRuleEnum::kSingle;
	user.userName = CharSpan(kDummyUserName, sizeof(kDummyUserName) - 1);
	user.credentials = Span<const CredentialStruct>();
	user.userUniqueId = 1;
	user.createdBy = kUndefinedFabricIndex;
	user.lastModifiedBy = kUndefinedFabricIndex;

	return true;
}

bool emberAfPluginDoorLockSetUser(EndpointId endpointId, uint16_t userIndex, FabricIndex creator, FabricIndex modifier,
				  const CharSpan &userName, uint32_t uniqueId, UserStatusEnum userStatus,
				  UserTypeEnum userType, CredentialRuleEnum credentialRule,
				  const CredentialStruct *credentials, size_t totalCredentials)
{
	/* Accept but ignore user modifications - we use a fixed dummy user */
	if (userIndex != 1) {
		return false;
	}
	return true;
}

bool emberAfPluginDoorLockGetCredential(EndpointId endpointId, uint16_t credentialIndex,
					CredentialTypeEnum credentialType,
					EmberAfPluginDoorLockCredentialInfo &credential)
{
	/* No credential management - return empty/available credential */
	credential.status = DlCredentialStatus::kAvailable;
	credential.credentialType = credentialType;
	credential.credentialData = ByteSpan();
	credential.createdBy = kUndefinedFabricIndex;
	credential.lastModifiedBy = kUndefinedFabricIndex;
	return true;
}

bool emberAfPluginDoorLockSetCredential(EndpointId endpointId, uint16_t credentialIndex, FabricIndex creator,
					FabricIndex modifier, DlCredentialStatus credentialStatus,
					CredentialTypeEnum credentialType, const ByteSpan &secret)
{
	/* Accept but ignore credential modifications */
	return true;
}

/* These callbacks run on the Matter thread. The server sends the LockOperation
 * event only for a failed command, a successful one is up to the application.
 * PublishLockState() does that, together with the new LockState. */

bool emberAfPluginDoorLockOnDoorLockCommand(EndpointId endpointId, const Nullable<chip::FabricIndex> &fabricIdx,
					    const Nullable<chip::NodeId> &nodeId, const Optional<ByteSpan> &pinCode,
					    OperationErrorEnum &err)
{
	/* The opener always runs for its full time and then switches itself off.
	 * Apple Home sends "lock" on a second tap, and an impatient double tap must
	 * not leave less than a second to push the door open. */
	LOG_INF("Door Lock command received, %s",
		BuzzerMgr().IsActive() ? "the opener finishes its time first" : "locked already");
	return true;
}

bool emberAfPluginDoorLockOnDoorUnlockCommand(EndpointId endpointId, const Nullable<chip::FabricIndex> &fabricIdx,
					      const Nullable<chip::NodeId> &nodeId, const Optional<ByteSpan> &pinCode,
					      OperationErrorEnum &err)
{
	LOG_INF("Door Unlock command received");

	/* A relock timer left over from an earlier UnlockWithTimeout would cut this
	 * activation short. The server starts a new one, if needed, after this. */
	DeviceLayer::SystemLayer().CancelTimer(DoorLockServer::DoorLockOnAutoRelockCallback,
					       reinterpret_cast<void *>(static_cast<uintptr_t>(endpointId)));

	if (!BuzzerMgr().Unlock({ BuzzerManager::OperationSource::kRemote, fabricIdx, nodeId })) {
		err = OperationErrorEnum::kUnspecified;
		return false;
	}
	AppTask::PublishLockState();
	return true;
}

void emberAfPluginDoorLockOnAutoRelock(chip::EndpointId endpointId)
{
	/* Nothing to do, the opener has its own timer. The server runs this one
	 * because of AutoRelockTime, see emberAfDoorLockClusterInitCallback(). */
	LOG_INF("Auto-relock reported");
}

void emberAfDoorLockClusterInitCallback(EndpointId endpoint)
{
	DoorLockServer::Instance().InitServer(endpoint);

	const auto logOnFailure = [](Protocols::InteractionModel::Status status, const char *attributeName) {
		if (status != Protocols::InteractionModel::Status::Success) {
			ChipLogError(Zcl, "Failed to set DoorLock %s: %x", attributeName, to_underlying(status));
		}
	};

	/* Configure as a simple electronic lock (no deadbolt) */
	logOnFailure(DoorLock::Attributes::LockType::Set(endpoint, DlLockType::kOther), "type");

	/* Minimal user support (1 user) for Apple Home compatibility */
	logOnFailure(DoorLock::Attributes::NumberOfTotalUsersSupported::Set(endpoint, kMaxUsers), "number of users");
	logOnFailure(DoorLock::Attributes::NumberOfPINUsersSupported::Set(endpoint, 0), "number of PIN users");
	logOnFailure(DoorLock::Attributes::NumberOfRFIDUsersSupported::Set(endpoint, 0), "number of RFID users");
	logOnFailure(DoorLock::Attributes::NumberOfCredentialsSupportedPerUser::Set(endpoint, 0),
		     "number of credentials per user");

	/* Tell controllers that this lock locks by itself, and when. The default, 0,
	 * means never, which contradicts what they see after every unlock. */
	logOnFailure(DoorLock::Attributes::AutoRelockTime::Set(endpoint, kAutoRelockTimeS), "auto relock time");

	/* No PIN required for remote operation (simple buzzer) */
	logOnFailure(DoorLock::Attributes::RequirePINforRemoteOperation::Set(endpoint, false),
		     "require PIN for remote operation");

	AppTask::PublishLockState();
}
