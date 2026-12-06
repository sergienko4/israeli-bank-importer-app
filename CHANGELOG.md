# Changelog

## [0.2.18](https://github.com/sergienko4/israeli-bank-importer-app/compare/israeli-bank-importer-app-v0.2.17...israeli-bank-importer-app-v0.2.18) (2026-12-06)


### Bug Fixes

* **release:** give the SMS build eas.json channels ([#289](https://github.com/sergienko4/israeli-bank-importer-app/issues/289)) ([31967ea](https://github.com/sergienko4/israeli-bank-importer-app/commit/31967eaf1b262b28ba46c710957d6006d0ec645a))
* **release:** read apksigner 37 signer lines ([#287](https://github.com/sergienko4/israeli-bank-importer-app/issues/287)) ([37b1ff8](https://github.com/sergienko4/israeli-bank-importer-app/commit/37b1ff833bbc8d6d12f0a66e9a7138181b7b379e))

## [0.2.17](https://github.com/sergienko4/israeli-bank-importer-app/compare/israeli-bank-importer-app-v0.2.16...israeli-bank-importer-app-v0.2.17) (2026-12-06)


### Features

* **android:** keep the SMS stash out of backup and device transfer ([#273](https://github.com/sergienko4/israeli-bank-importer-app/issues/273)) ([87e9dc5](https://github.com/sergienko4/israeli-bank-importer-app/commit/87e9dc5d7903f1bc6c8fe8a79c7cc32ac5bac4c4))
* **auth:** release the push registration on disconnect and re-pair ([#276](https://github.com/sergienko4/israeli-bank-importer-app/issues/276)) ([e667bd7](https://github.com/sergienko4/israeli-bank-importer-app/commit/e667bd746fc25d194f92c276cb7dc7c6fe2cea14))
* **security:** add a persisted OTP send ledger ([#249](https://github.com/sergienko4/israeli-bank-importer-app/issues/249)) ([3badd1a](https://github.com/sergienko4/israeli-bank-importer-app/commit/3badd1a73cbbd1a001bdf7c084f8bc9bf9d44784))
* **security:** bind held messages to the pairing they were captured under ([#259](https://github.com/sergienko4/israeli-bank-importer-app/issues/259)) ([b12359b](https://github.com/sergienko4/israeli-bank-importer-app/commit/b12359bafd9198ac0248d6691bed9070d1ca7cdc))
* **security:** bind OTP capture to its pairing — part 4/8 (1/2): the hold flag carries the pairing id ([#270](https://github.com/sergienko4/israeli-bank-importer-app/issues/270)) ([19f1f5a](https://github.com/sergienko4/israeli-bank-importer-app/commit/19f1f5aef88459b5bf17577c03eda527d58e14d0))
* **security:** bind OTP capture to its pairing — part 4/8 (2/2): re-open holding once a legacy pairing stores its id ([#271](https://github.com/sergienko4/israeli-bank-importer-app/issues/271)) ([2b7dca5](https://github.com/sergienko4/israeli-bank-importer-app/commit/2b7dca56ebc7eab748a97e100a10c47cf00716e6))
* **security:** bind OTP capture to its pairing — part 7/8: native: held messages record their pairing ([#263](https://github.com/sergienko4/israeli-bank-importer-app/issues/263)) ([ce7dcd6](https://github.com/sergienko4/israeli-bank-importer-app/commit/ce7dcd6a376bf771c05db5c0664a96356739f830))
* **security:** bind the auto-read window to the pairing that read its requests ([#261](https://github.com/sergienko4/israeli-bank-importer-app/issues/261)) ([c3255b5](https://github.com/sergienko4/israeli-bank-importer-app/commit/c3255b5302b35cb7ae2ec3a52ceb92cfa239584f))
* **security:** enforce one automatic OTP send — part 2/7: pairing id ([#250](https://github.com/sergienko4/israeli-bank-importer-app/issues/250)) ([52fa114](https://github.com/sergienko4/israeli-bank-importer-app/commit/52fa114b23b06b046a616e8c210e05a7e4ce9273))
* **security:** enforce one automatic OTP send — part 4/7: channel pairing ([#252](https://github.com/sergienko4/israeli-bank-importer-app/issues/252)) ([f61e61e](https://github.com/sergienko4/israeli-bank-importer-app/commit/f61e61e70bc315f7a6084d4e03e9da14320f64d0))
* **security:** enforce one automatic OTP send — part 5/7: pairing clean-up ([#253](https://github.com/sergienko4/israeli-bank-importer-app/issues/253)) ([f380507](https://github.com/sergienko4/israeli-bank-importer-app/commit/f3805070d5b102ab849c60b7b53c8ad860fde7a6))
* **security:** enforce one automatic OTP send — part 7/7: held-code drain ([#255](https://github.com/sergienko4/israeli-bank-importer-app/issues/255)) ([271937d](https://github.com/sergienko4/israeli-bank-importer-app/commit/271937d53a3120e7021e24868d4509393d97fb07))
* **security:** give the direct background send its one claim ([#254](https://github.com/sergienko4/israeli-bank-importer-app/issues/254)) ([b37c8ac](https://github.com/sergienko4/israeli-bank-importer-app/commit/b37c8ac3f107e933816a8786a857db321de8e979))
* **security:** harden the release pipeline (phase 0-1) ([#245](https://github.com/sergienko4/israeli-bank-importer-app/issues/245)) ([e909686](https://github.com/sergienko4/israeli-bank-importer-app/commit/e9096860b80fdd97c8e170c062249d81aa5bf117))
* **security:** refuse a captured message sent under another pairing ([#262](https://github.com/sergienko4/israeli-bank-importer-app/issues/262)) ([c89397e](https://github.com/sergienko4/israeli-bank-importer-app/commit/c89397e428a0ee0013bd9551c4e8ae6871078e1d))
* **security:** refuse background capture on a revoked or unreadable grant ([#257](https://github.com/sergienko4/israeli-bank-importer-app/issues/257)) ([709fcf7](https://github.com/sergienko4/israeli-bank-importer-app/commit/709fcf79b2ecdcb4e9bdc229f08b73d16b0f008b))
* **security:** run one capture task and keep a merged start's message ([#264](https://github.com/sergienko4/israeli-bank-importer-app/issues/264)) ([5ba740b](https://github.com/sergienko4/israeli-bank-importer-app/commit/5ba740b9b0822517378687c476272a724fb81b81))
* **ui:** rebuild the app on one design system ([#229](https://github.com/sergienko4/israeli-bank-importer-app/issues/229)) ([8cfe698](https://github.com/sergienko4/israeli-bank-importer-app/commit/8cfe6986f0fdf465ed391261906e3576e07dd988))


### Bug Fixes

* address merged-PR review findings ([#243](https://github.com/sergienko4/israeli-bank-importer-app/issues/243)) ([c5de9c0](https://github.com/sergienko4/israeli-bank-importer-app/commit/c5de9c083b9126216cae477042ea154db626ed01))
* **android:** hold a future-dated SMS as arriving now ([#274](https://github.com/sergienko4/israeli-bank-importer-app/issues/274)) ([f4b96b5](https://github.com/sergienko4/israeli-bank-importer-app/commit/f4b96b572428a9877933ae2e5ffdfb17ccc20a97))
* **api:** keep authenticated requests on their session origin ([#272](https://github.com/sergienko4/israeli-bank-importer-app/issues/272)) ([486047b](https://github.com/sergienko4/israeli-bank-importer-app/commit/486047bd416b7598100ed1d537228774cc978351))
* **ci:** keep preview updates out of the release channels' branches ([#278](https://github.com/sergienko4/israeli-bank-importer-app/issues/278)) ([e542732](https://github.com/sergienko4/israeli-bank-importer-app/commit/e5427323353e0e212915bb7a58063a3b2b3e0dbf))
* **ci:** keep the npm cache out of privileged jobs ([#277](https://github.com/sergienko4/israeli-bank-importer-app/issues/277)) ([cd337f4](https://github.com/sergienko4/israeli-bank-importer-app/commit/cd337f4222e975250ca399ac425577b114dd739c))
* **ci:** reject lockfile shapes that make npm ci install unchecked code ([#280](https://github.com/sergienko4/israeli-bank-importer-app/issues/280)) ([bec7b25](https://github.com/sergienko4/israeli-bank-importer-app/commit/bec7b2522c7a91e35a93dc662960ed22adb62633))
* **ci:** split the SDK refresh so refreshed code never runs with write access ([#279](https://github.com/sergienko4/israeli-bank-importer-app/issues/279)) ([1dc20f0](https://github.com/sergienko4/israeli-bank-importer-app/commit/1dc20f01278a794e13e496db4b4bc7b06600e1ac))
* make cold-run tests deterministic and preserve mount animations ([#239](https://github.com/sergienko4/israeli-bank-importer-app/issues/239)) ([8de47de](https://github.com/sergienko4/israeli-bank-importer-app/commit/8de47dec9e24a4bb301a6a74b9d33ac1af2b255a))
* **security:** keep startup from re-opening a flag a concurrent repair closed ([#269](https://github.com/sergienko4/israeli-bank-importer-app/issues/269)) ([74b2ba0](https://github.com/sergienko4/israeli-bank-importer-app/commit/74b2ba05b8b6e16c1c18a87883c8772017682e35))
* **security:** repair a revoked SMS grant on every background path ([#267](https://github.com/sergienko4/israeli-bank-importer-app/issues/267)) ([985b78e](https://github.com/sergienko4/israeli-bank-importer-app/commit/985b78ea631359d9733b720932a1e2d329ee66c2))

## [0.2.16](https://github.com/sergienko4/israeli-bank-importer-app/compare/israeli-bank-importer-app-v0.2.15...israeli-bank-importer-app-v0.2.16) (2026-11-22)


### Bug Fixes

* **a11y:** expose headings and empty-run status ([#207](https://github.com/sergienko4/israeli-bank-importer-app/issues/207)) ([cda6347](https://github.com/sergienko4/israeli-bank-importer-app/commit/cda63475a80ff82f3f9f905c8a376d580391ee79))
* **api:** bound requests and serialize writes ([#204](https://github.com/sergienko4/israeli-bank-importer-app/issues/204)) ([d291ebc](https://github.com/sergienko4/israeli-bank-importer-app/commit/d291ebc38326eed0bbb21d1369793865565ad33b))
* **otp:** guard automatic prompt sends ([#213](https://github.com/sergienko4/israeli-bank-importer-app/issues/213)) ([e6d34fc](https://github.com/sergienko4/israeli-bank-importer-app/commit/e6d34fc4e0c92b48c64b8caeb6f6d1deffc36c87))
* **otp:** harden submission transport ([#212](https://github.com/sergienko4/israeli-bank-importer-app/issues/212)) ([b917ea5](https://github.com/sergienko4/israeli-bank-importer-app/commit/b917ea50be95998d179e3950c4f93e14e09083a3))
* **otp:** own the channel cache write ([#215](https://github.com/sergienko4/israeli-bank-importer-app/issues/215)) ([1af8885](https://github.com/sergienko4/israeli-bank-importer-app/commit/1af8885b5dc495cd40e56ac5bcdb0328bd058a35))
* **otp:** own the settings screen state ([#217](https://github.com/sergienko4/israeli-bank-importer-app/issues/217)) ([7ec518c](https://github.com/sergienko4/israeli-bank-importer-app/commit/7ec518c0a9645added7e699f63a9a4a86fef744b))
* **otp:** own the watcher queue and prompt ([#216](https://github.com/sergienko4/israeli-bank-importer-app/issues/216)) ([47dc764](https://github.com/sergienko4/israeli-bank-importer-app/commit/47dc7643f944cddbab5d9a1922de97c5bf41e6ed))
* **ui:** preserve numeric drafts ([#208](https://github.com/sergienko4/israeli-bank-importer-app/issues/208)) ([6fc79af](https://github.com/sergienko4/israeli-bank-importer-app/commit/6fc79af48f6005aae4403bc55d8d5c846726521d))

## [0.2.15](https://github.com/sergienko4/israeli-bank-importer-app/compare/israeli-bank-importer-app-v0.2.14...israeli-bank-importer-app-v0.2.15) (2026-10-05)


### Bug Fixes

* **release:** pass signing secrets to SMS build ([#149](https://github.com/sergienko4/israeli-bank-importer-app/issues/149)) ([0ec8eff](https://github.com/sergienko4/israeli-bank-importer-app/commit/0ec8eff3dbfde785ea0a7f7fac7571a8f9be3b47))

## [0.2.14](https://github.com/sergienko4/israeli-bank-importer-app/compare/israeli-bank-importer-app-v0.2.13...israeli-bank-importer-app-v0.2.14) (2026-10-02)


### Bug Fixes

* **auth:** make refresh-token renewal safe for background work ([#138](https://github.com/sergienko4/israeli-bank-importer-app/issues/138)) ([25c5ed0](https://github.com/sergienko4/israeli-bank-importer-app/commit/25c5ed026475f9e62137d5bec5019382f77506ea))
* **otp:** capture SMS codes with the app closed ([#139](https://github.com/sergienko4/israeli-bank-importer-app/issues/139)) ([c2a63cc](https://github.com/sergienko4/israeli-bank-importer-app/commit/c2a63cc999c6a3872d849f772bf11f3d48c77eff))
* **otp:** serialize writes to held SMS messages ([#141](https://github.com/sergienko4/israeli-bank-importer-app/issues/141)) ([9341266](https://github.com/sergienko4/israeli-bank-importer-app/commit/9341266fc7170de06cef5066ce0b0d035b05cb09))
* **release:** guide restoring a withdrawn SMS APK ([#142](https://github.com/sergienko4/israeli-bank-importer-app/issues/142)) ([0f52cd0](https://github.com/sergienko4/israeli-bank-importer-app/commit/0f52cd0a9c30c21366ef50904a397116742c4d12))

## [0.2.13](https://github.com/sergienko4/israeli-bank-importer-app/compare/israeli-bank-importer-app-v0.2.12...israeli-bank-importer-app-v0.2.13) (2026-09-30)


### Features

* **sms:** publish zero-touch APK variant ([#135](https://github.com/sergienko4/israeli-bank-importer-app/issues/135)) ([11b79e1](https://github.com/sergienko4/israeli-bank-importer-app/commit/11b79e136e2c5ba4c8d74936faa90573bd3b9552))


### Bug Fixes

* **deps:** resolve 5 Dependabot security alerts ([#133](https://github.com/sergienko4/israeli-bank-importer-app/issues/133)) ([59d684b](https://github.com/sergienko4/israeli-bank-importer-app/commit/59d684b802958464e725b2541a32298eff6796ce))

## [0.2.12](https://github.com/sergienko4/israeli-bank-importer-app/compare/israeli-bank-importer-app-v0.2.11...israeli-bank-importer-app-v0.2.12) (2026-08-31)


### Bug Fixes

* **ci:** report Expo SDK pin drift ([#109](https://github.com/sergienko4/israeli-bank-importer-app/issues/109)) ([1119b48](https://github.com/sergienko4/israeli-bank-importer-app/commit/1119b484f8a8a7df5701201a95f2566da7dc15a4))
* **deps:** follow Expo SDK 57 react-native pin ([#110](https://github.com/sergienko4/israeli-bank-importer-app/issues/110)) ([eee517a](https://github.com/sergienko4/israeli-bank-importer-app/commit/eee517a857e33cdb65363ead0c47a1e3da09ff06))

## [0.2.11](https://github.com/sergienko4/israeli-bank-importer-app/compare/israeli-bank-importer-app-v0.2.10...israeli-bank-importer-app-v0.2.11) (2026-08-18)


### Bug Fixes

* **ci:** anchor Expo version gate to local SDK ([#97](https://github.com/sergienko4/israeli-bank-importer-app/issues/97)) ([6862499](https://github.com/sergienko4/israeli-bank-importer-app/commit/686249933f9ed64d930c9f024f321a784a8221e6))
* **security:** patch image-size DoS loops (CVE-2025-71329, CVE-2025-71330) ([#99](https://github.com/sergienko4/israeli-bank-importer-app/issues/99)) ([829d49c](https://github.com/sergienko4/israeli-bank-importer-app/commit/829d49cb66dc34d7719bf88e96bae0c7c1753e5d))

## [0.2.10](https://github.com/sergienko4/israeli-bank-importer-app/compare/israeli-bank-importer-app-v0.2.9...israeli-bank-importer-app-v0.2.10) (2026-08-05)


### Bug Fixes

* drop RECEIVE_SMS so the APK can be installed ([#82](https://github.com/sergienko4/israeli-bank-importer-app/issues/82)) ([3f0fef2](https://github.com/sergienko4/israeli-bank-importer-app/commit/3f0fef263e7b902147887853b3bbb952e0a99862))

## [0.2.9](https://github.com/sergienko4/israeli-bank-importer-app/compare/israeli-bank-importer-app-v0.2.8...israeli-bank-importer-app-v0.2.9) (2026-08-05)


### Bug Fixes

* **otp:** read the SMS code with the app closed ([#80](https://github.com/sergienko4/israeli-bank-importer-app/issues/80)) ([cff4c35](https://github.com/sergienko4/israeli-bank-importer-app/commit/cff4c3560e2766007e8e9802b37f5586e2cb6a32))

## [0.2.8](https://github.com/sergienko4/israeli-bank-importer-app/compare/israeli-bank-importer-app-v0.2.7...israeli-bank-importer-app-v0.2.8) (2026-08-04)


### Bug Fixes

* **otp:** gate SMS capture on the app OTP channel ([#78](https://github.com/sergienko4/israeli-bank-importer-app/issues/78)) ([9da9d10](https://github.com/sergienko4/israeli-bank-importer-app/commit/9da9d1094e1b435f481f5c40e7b0f91443f8d5a7))

## [0.2.7](https://github.com/sergienko4/israeli-bank-importer-app/compare/israeli-bank-importer-app-v0.2.6...israeli-bank-importer-app-v0.2.7) (2026-08-04)


### Features

* **otp:** capture bank SMS one-time codes ([#76](https://github.com/sergienko4/israeli-bank-importer-app/issues/76)) ([54a7d72](https://github.com/sergienko4/israeli-bank-importer-app/commit/54a7d72d8f171d4c522ae23563af23f4048f5321))

## [0.2.6](https://github.com/sergienko4/israeli-bank-importer-app/compare/israeli-bank-importer-app-v0.2.5...israeli-bank-importer-app-v0.2.6) (2026-08-03)


### Bug Fixes

* **deps:** align pinned packages to Expo SDK 57 ([#73](https://github.com/sergienko4/israeli-bank-importer-app/issues/73)) ([15674a2](https://github.com/sergienko4/israeli-bank-importer-app/commit/15674a28727eb3aaf65809d4a2e094d5460b8438))
* **deps:** declare react-native-worklets directly ([#71](https://github.com/sergienko4/israeli-bank-importer-app/issues/71)) ([92b3a59](https://github.com/sergienko4/israeli-bank-importer-app/commit/92b3a59d7925fbe61ab2510754c8f90e4d558a30))

## [0.2.5](https://github.com/sergienko4/israeli-bank-importer-app/compare/israeli-bank-importer-app-v0.2.4...israeli-bank-importer-app-v0.2.5) (2026-08-03)


### Bug Fixes

* **ui:** keep fields visible above the keyboard ([#66](https://github.com/sergienko4/israeli-bank-importer-app/issues/66)) ([b809be4](https://github.com/sergienko4/israeli-bank-importer-app/commit/b809be463860568c7f5a90fc4850329a165b2b55))

## [0.2.4](https://github.com/sergienko4/israeli-bank-importer-app/compare/israeli-bank-importer-app-v0.2.3...israeli-bank-importer-app-v0.2.4) (2026-08-02)


### Features

* **api:** read the importer's replies against its contract ([#64](https://github.com/sergienko4/israeli-bank-importer-app/issues/64)) ([ae57133](https://github.com/sergienko4/israeli-bank-importer-app/commit/ae571339e0e60be5fd3c30863f14ec96884c89c6))

## [0.2.3](https://github.com/sergienko4/israeli-bank-importer-app/compare/israeli-bank-importer-app-v0.2.2...israeli-bank-importer-app-v0.2.3) (2026-08-01)


### Features

* **auth:** sign in through the importer's own login page ([#59](https://github.com/sergienko4/israeli-bank-importer-app/issues/59)) ([6c533cf](https://github.com/sergienko4/israeli-bank-importer-app/commit/6c533cfb8bead0d8f0ee30fbf87f97887758fa2e))


### Bug Fixes

* **ui:** stop errors hiding below the fold ([#63](https://github.com/sergienko4/israeli-bank-importer-app/issues/63)) ([c161d3c](https://github.com/sergienko4/israeli-bank-importer-app/commit/c161d3cc97297876d05542d1c51c2016aef0fff9))

## [0.2.2](https://github.com/sergienko4/israeli-bank-importer-app/compare/israeli-bank-importer-app-v0.2.1...israeli-bank-importer-app-v0.2.2) (2026-07-30)


### Bug Fixes

* **ui:** resolve Sonar S4782 and guard against it ([#52](https://github.com/sergienko4/israeli-bank-importer-app/issues/52)) ([1f6b1a6](https://github.com/sergienko4/israeli-bank-importer-app/commit/1f6b1a6aa3482362d156d54831e8d68809a1f406))

## [0.2.1](https://github.com/sergienko4/israeli-bank-importer-app/compare/israeli-bank-importer-app-v0.2.0...israeli-bank-importer-app-v0.2.1) (2026-07-29)


### Features

* update the app without the app store ([#45](https://github.com/sergienko4/israeli-bank-importer-app/issues/45)) ([e25a4d5](https://github.com/sergienko4/israeli-bank-importer-app/commit/e25a4d5613ad4abaa1a7d7b67b2320dedde25093))


### Bug Fixes

* **ci:** exempt app.json from the format check ([#44](https://github.com/sergienko4/israeli-bank-importer-app/issues/44)) ([e64d383](https://github.com/sergienko4/israeli-bank-importer-app/commit/e64d383b9044b684ef1e21f0d8584a5e730688a2))
* publish an installable APK with each release ([#42](https://github.com/sergienko4/israeli-bank-importer-app/issues/42)) ([66cccd5](https://github.com/sergienko4/israeli-bank-importer-app/commit/66cccd5d5b4fb778f6519a63e4d68b1848ab4621))

## [0.2.0](https://github.com/sergienko4/israeli-bank-importer-app/compare/israeli-bank-importer-app-v0.1.0...israeli-bank-importer-app-v0.2.0) (2026-07-29)


### Features

* banks + targets editor ([bc3ca67](https://github.com/sergienko4/israeli-bank-importer-app/commit/bc3ca677e94e2989ec725f238c481b0ae180e226))
* connect + log in to a self-hosted importer ([fa42656](https://github.com/sergienko4/israeli-bank-importer-app/commit/fa4265698e351abab55a5bcafefa0a7e19aa6cc5))
* design system + Expo SDK 54 realign ([#18](https://github.com/sergienko4/israeli-bank-importer-app/issues/18)) ([877609d](https://github.com/sergienko4/israeli-bank-importer-app/commit/877609ddf668598505d0877785ca6851fecdee8a))
* import status screen ([55c0a7b](https://github.com/sergienko4/israeli-bank-importer-app/commit/55c0a7b70fd3e6fa31165abd719703fb9a6c7864))
* manifest-driven config editing ([2279f37](https://github.com/sergienko4/israeli-bank-importer-app/commit/2279f371e407f650d09044621bc49d3c6876d49e))
* push notifications (register + deep-link) ([22ff07f](https://github.com/sergienko4/israeli-bank-importer-app/commit/22ff07ff389b5770227c96d4a2473fbb7d0ae0c6))
* remaining app features (schema, motion, nav, home, OTP, reconnect) ([#26](https://github.com/sergienko4/israeli-bank-importer-app/issues/26)) ([27c0387](https://github.com/sergienko4/israeli-bank-importer-app/commit/27c0387eec596dd410eac5d4dee0b8c066ed2e12))


### Bug Fixes

* check text files out with LF on Windows ([#36](https://github.com/sergienko4/israeli-bank-importer-app/issues/36)) ([a8476c0](https://github.com/sergienko4/israeli-bank-importer-app/commit/a8476c0cd1bbfb53800d357e41cb3fb511ec5db3))
* **ci:** correct the changelog link-check exclusion ([#40](https://github.com/sergienko4/israeli-bank-importer-app/issues/40)) ([b6887c0](https://github.com/sergienko4/israeli-bank-importer-app/commit/b6887c0ef4d2cc8a448f1fe9e61da5402d0658c1))
