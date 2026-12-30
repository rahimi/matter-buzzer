/*
 * Copyright (c) 2026
 *
 * SPDX-License-Identifier: LicenseRef-Nordic-5-Clause
 */

#include "ring_sensor.h"

#include "active_hold.h"
#include "endpoints.h"
#include "matter_work.h"

#include <app/clusters/boolean-state-server/CodegenIntegration.h>

#include <zephyr/drivers/gpio.h>
#include <zephyr/kernel.h>
#include <zephyr/logging/log.h>

LOG_MODULE_REGISTER(ring_sensor, CONFIG_CHIP_APP_LOG_LEVEL);

namespace
{
const gpio_dt_spec sGpio = GPIO_DT_SPEC_GET(DT_ALIAS(doorring_detect), gpios);
gpio_callback sGpioCallback;

/* Written with interrupts locked, or in the interrupt itself. */
volatile bool sRinging;
volatile uint32_t sRingStartMs;
/* False from the start of a ring until Publish() has seen it. */
volatile bool sRingPublished = true;

MatterWork sPublishWork(RingSensor::Publish);

/* The devicetree flags carry the polarity (active low, pull-up), so 1 means
 * the ring contact is closed, i.e. somebody is ringing. */
bool InputActive()
{
	return gpio_pin_get_dt(&sGpio) == 1;
}

/* Interrupts locked, or in the interrupt. */
void LatchRing()
{
	if (!sRinging) {
		sRinging = true;
		sRingPublished = false;
		sRingStartMs = k_uptime_get_32();
		sPublishWork.Submit();
	}
}

/* Runs when the input has had no edge for the debounce time. */
void ReleaseHandler(k_work *work)
{
	k_work_delayable *delayable = k_work_delayable_from_work(work);
	const unsigned int key = irq_lock();

	if (InputActive()) {
		/* Still ringing. The edge at the end schedules this again. */
		LatchRing();
		irq_unlock(key);
		return;
	}

	const uint32_t elapsedMs = k_uptime_get_32() - sRingStartMs;

	if (sRinging && !sRingPublished) {
		/* The Matter thread is busy. Ending the ring now would lose it. */
		k_work_reschedule(delayable, K_MSEC(CONFIG_DOOR_RING_DEBOUNCE_MS));
	} else if (sRinging && elapsedMs < CONFIG_DOOR_RING_MIN_REPORT_MS) {
		k_work_reschedule(delayable, K_MSEC(CONFIG_DOOR_RING_MIN_REPORT_MS - elapsedMs));
	} else if (sRinging) {
		sRinging = false;
		sPublishWork.Submit();
	}

	irq_unlock(key);
}

K_WORK_DELAYABLE_DEFINE(sReleaseWork, ReleaseHandler);

/* Runs a moment after the contact closed. Interference is over by then. */
void ConfirmHandler(k_work *)
{
	const unsigned int key = irq_lock();

	if (InputActive()) {
		LatchRing();
	}

	irq_unlock(key);
}

K_WORK_DELAYABLE_DEFINE(sConfirmWork, ConfirmHandler);

void EdgeHandler(const device *, gpio_callback *, uint32_t)
{
	/* Confirm the start much sooner than the end, so that a ring shorter than
	 * the debounce time still counts, but interference on the wire does not. */
	if (InputActive()) {
		k_work_schedule(&sConfirmWork, K_MSEC(CONFIG_DOOR_RING_CONFIRM_MS));
	}
	k_work_reschedule(&sReleaseWork, K_MSEC(CONFIG_DOOR_RING_DEBOUNCE_MS));
}
} /* namespace */

namespace RingSensor
{
int Init()
{
	if (!gpio_is_ready_dt(&sGpio)) {
		LOG_ERR("Ring input device not ready");
		return -ENODEV;
	}

	int ret = gpio_pin_configure_dt(&sGpio, GPIO_INPUT);

	if (ret < 0) {
		LOG_ERR("Failed to configure the ring input: %d", ret);
		return ret;
	}

	/* Let the pull-up charge the line before the first edge can count. */
	k_sleep(K_MSEC(1));

	gpio_init_callback(&sGpioCallback, EdgeHandler, BIT(sGpio.pin));
	ret = gpio_add_callback(sGpio.port, &sGpioCallback);
	if (ret < 0) {
		LOG_ERR("Failed to add the ring input callback: %d", ret);
		return ret;
	}

	ret = gpio_pin_interrupt_configure_dt(&sGpio, GPIO_INT_EDGE_BOTH);
	if (ret < 0) {
		LOG_ERR("Failed to configure the ring input interrupt: %d", ret);
		return ret;
	}

	/* Somebody may be ringing already. */
	k_work_reschedule(&sReleaseWork, K_NO_WAIT);

	return 0;
}

void Publish()
{
	static bool sPublishedRinging;

	const unsigned int key = irq_lock();
	const bool ringing = sRinging;

	if (ringing) {
		sRingPublished = true;
	}
	irq_unlock(key);

	auto *cluster = chip::app::Clusters::BooleanState::FindClusterOnEndpoint(kRingSensorEndpointId);

	if (cluster == nullptr) {
		LOG_ERR("No Boolean State cluster on endpoint %u", kRingSensorEndpointId);
		return;
	}

	/* An unlock command usually follows a ring. Enter active mode first, so
	 * that the report itself already goes out in it. */
	if (ringing && !sPublishedRinging) {
		ActiveHold::Start();
	}
	sPublishedRinging = ringing;

	LOG_INF("Door ring: %s", ringing ? "RINGING" : "idle");
	cluster->SetStateValue(!ringing);
}
} /* namespace RingSensor */
