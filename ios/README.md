# Budget HQ Pro for iOS

## Signed packages

After merging to the default branch, run **Package signed iOS app** with the standard or FinanceKit scheme, distribution method, and next build number. Configure the `ios-signing` GitHub environment with `IOS_TEAM_ID` as a variable and the following secrets.

- `IOS_CERTIFICATE_BASE64` and `IOS_CERTIFICATE_PASSWORD` for the signing identity exported as a password-protected PKCS#12 file.
- `IOS_APP_PROFILE_BASE64` for `com.budgethqpro.ios` and `IOS_WIDGET_PROFILE_BASE64` for `com.budgethqpro.ios.widget`. Both profiles must include `group.com.budgethqpro.ios`. The FinanceKit scheme also needs an app profile with Apple's managed entitlement.

Use a development certificate and profiles containing registered devices for `debugging`. Use an Apple Distribution certificate and App Store Connect profiles for `app-store-connect`. The workflow exports a signed IPA artifact. To validate and upload the distribution package, select `upload_to_app_store_connect` and configure `IOS_ASC_KEY_ID` and `IOS_ASC_ISSUER_ID` as variables and the base64-encoded App Store Connect API private key as the `IOS_ASC_KEY_BASE64` secret. Register the app in App Store Connect first. After processing, assign its build to testers in TestFlight. [Apple build upload](https://developer.apple.com/help/app-store-connect/manage-builds/upload-builds) · [Apple beta distribution](https://developer.apple.com/documentation/Xcode/distributing-your-app-for-beta-testing-and-releases)

## Local development

Generate the project on macOS with XcodeGen using `xcodegen generate --spec ios/project.yml`. The `BudgetHQ` scheme builds the native overview and WidgetKit extension. Configure an Apple development team for both targets and register the App Group `group.com.budgethqpro.ios`. The dashboard uses the existing website account and saves its mobile session in the device-only Keychain.

The `BudgetHQ-FinanceKit` scheme adds Apple Wallet access after Apple grants the managed FinanceKit capability for `com.budgethqpro.ios`. On a supported iPhone, authorize Wallet, choose a source and ledger account, preview the posted rows, then confirm which to import. Export as CSV and use web Import to resolve possible matches or transfers. The widget uses account and review counts only, and clears its snapshot when the app hides details, changes households or signs out.

Both schemes can preview an original Apple Card CSV from Files into a USD credit-card account in the selected budget space. Select purchases or credits to post. Use the Apple Card CSV profile in web Import to review card payments and possible matches. [Apple Card export instructions](https://support.apple.com/en-us/102284)

Run the manual **Build iOS and widgets** workflow for native changes before merge or release, not on every PR update. The GitHub iOS build checks both schemes without signing and exercises Wallet CSV formatting with sample credits and debits. Verify sign-in, sign-out, budget-space switching, widget refresh, device-lock privacy, Wallet consent, access revocation and ledger reconciliation on a provisioned iPhone before distribution. [Apple FinanceKit](https://developer.apple.com/financekit/) · [WidgetKit timelines](https://developer.apple.com/documentation/widgetkit/keeping-a-widget-up-to-date/)
