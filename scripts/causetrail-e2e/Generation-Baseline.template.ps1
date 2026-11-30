# Generated before approval. This is a prerequisite, never a retry/recovery exception.
function Assert-GenerationBaseline {
 $script:FailurePhase='BASELINE_RESULT_PREREQUISITE'
 $script:RequiredAsset=Result-Path 'baseline'
 Require (Test-Path -LiteralPath $script:RequiredAsset -PathType Leaf) 'BASELINE_RESULT_REQUIRED_BEFORE_GENERATE'
 $proof=Read-Proof 'baseline'
 Require ($proof.value.status -ceq 'LIVE_POLICY_BASELINE_READONLY_OK' -and $proof.value.operation -ceq 'Baseline' -and $proof.value.policyEnabled -eq $false -and $proof.value.protectedWriteAttempts -eq 0 -and $proof.value.policySha256 -ceq '601b144480916f916b4869dd4e3250bc03d03ad99f01b87f8c1168fdc348f249' -and $proof.value.boundRunId -ceq 'd404958eef9b45168d6f7a169980058f' -and $proof.value.jointAuthorizationSha256 -ceq '5f190886885a2caf0b78f0a0143f4686000af2fadcf2fb4b68b3f34702b39792') 'BASELINE_RESULT_NOT_ACCEPTABLE'
 $script:FailurePhase='BASELINE_RESULT_INDEPENDENT_CONFIRMATION'
 return $proof
}
