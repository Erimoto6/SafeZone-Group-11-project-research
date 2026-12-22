# Connect Room 101 directly to Firebase

The NodeMCU writes readings to Firebase Realtime Database. The SafeZone backend on Render reads them and saves changes to thresholds and mist commands. After the setup and USB upload, the NodeMCU needs power and its own internet connection. The laptop can be off.

## Firebase Console

1. Open project **safezone-e2f6b**. In **Authentication → Sign-in method**, enable **Email/Password**. In **Users**, add a dedicated account for the Room 101 controller and copy its **User UID**. Use a password dedicated to this device.
2. In **Realtime Database → Data**, expand **core → rooms** and find the entry whose `room_no` is the number `101`. Note the key above that room's fields. The key is the internal room ID.
3. Under the database root, add `device_auth`. Add the following two values inside it as **strings**.

   | Key | String value |
   | --- | --- |
   | `room101_uid` | The dedicated account's Firebase User UID |
   | `room101_id` | The Room 101 internal key from step 2 |

4. In **Realtime Database → Rules**, back up the current rules. Compare them with [the rules for direct device access](../../database/realtime-database.rules.json) and publish the updated rules. If the project has custom rules beyond the repository version, retain those changes when applying the new Room 101 rules.

## Arduino IDE

1. Open `SafeZone_NodeMCU_Online.ino` with `SafeZoneTrust.h` and `SafeZoneFirebase.h` in the same sketch folder. Copy `SafeZoneDeviceSecrets.h.example` to `SafeZoneDeviceSecrets.h` if the private header is absent.
2. In the private header, fill in the dedicated Firebase email and password between the quotes and save. This file belongs on the computer used to upload the sketch. The sketch already includes the project's public Firebase Web API key and database URL.
3. Select **NodeMCU 1.0 (ESP-12E Module)**. Under **Tools → MMU**, select **16KB cache + 48KB IRAM and 2nd Heap (shared)** so BearSSL can allocate its TLS buffers on the second heap. Click **Verify**. Connect the NodeMCU via USB, select its COM port and click **Upload**. If Wi-Fi needs setting up, use the SafeZone setup portal to connect the board to a 2.4 GHz network with internet access. Direct mode uses the credentials from the private header.
4. In the SafeZone service on Render, add the environment variable `HARDWARE_DIRECT_FIREBASE=true` and deploy the Realtime Database branch if needed. If the existing hardware forwarding key is already configured, the dashboard can also display readings through that existing setting.
5. In **Realtime Database → Data → core → hardware_latest → [Room 101 internal key]**, check that `observed_ms` advances. After you see it advance, stop the old Windows forwarder and check it advances again. Check the Room 101 timestamp on the Render dashboard too.

Threshold changes are picked up on the next successful settings poll, normally within about 30 seconds. The CO₂ status on the LCD, the CO₂ contribution to the status LEDs, and the controller’s critical CO₂ SMS use the app’s warning and limit values. Before the first successful poll after startup, the CO₂ warning starts at 1,000 ppm and the critical limit at 1,200 ppm. The LEDs and bottom LCD line show the highest severity across CO₂, temperature, and humidity once settings are loaded. For example, `CO2:701 HUM WARN` means humidity is driving the yellow light. When readings tie, the display shows one of the readings at that level. The two Firebase credential fields can stay empty to use the existing firmware connection. Actual mist switching requires confirming the dedicated relay's PCF8574 control pin and active-low wiring before changing `HUMIDIFIER_PCF_PIN`. Once it is configured, test both switch positions against the physical humidifier.


## Check the board's Firebase status

In direct mode, the LCD's top line reports the Firebase connection. `FB: Reading sent` means Firebase accepted a reading. `FB: Check login` means Firebase rejected the device email or password. A message beginning with `FB: Login`, `FB: Room` or `FB: Send` followed by an HTTP, TLS or network code identifies the stage to check. The LCD shows status codes without printing credentials or tokens. `FB: Login TLS -1000` means BearSSL ran out of memory allocating its TLS structures or buffers. Check the MMU setting in step 3, then upload again.


The bottom LCD line can show `LED? 0xNN` when the configured LED controller address does not respond and the sketch finds one other possible expander address. Confirm that address belongs to the external LED module before setting `PCF8574_ADDR` to it. If the display shows `LED missing`, check the external expander's power, ground and I²C wiring with the board powered off. `LED addrs?` means more than one possible address responded. The LCD backpack has its own address, `0x27`.


## Use Automatic or Manual mist control

Publish the current database rules before uploading the firmware with a configured mist relay. Automatic mist turns on below 30% relative humidity and turns off at 35% to avoid rapid switching. An admin can tap the mist switch while it is in Automatic to take manual control, then tap the same switch again to return to Automatic. The dashboard shows the mode and output acknowledged by the controller. The controller turns off the relay when it loses contact, and a previous manual ON command cannot restart it in a new session.
