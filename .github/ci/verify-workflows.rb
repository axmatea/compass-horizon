# Run the actual workflow step with a simulated xcrun. Only Ruby's standard
# library and the runner's Bash are required, including on Linux.
require 'open3'
require 'tmpdir'
require 'yaml'

def workflow(name)
  YAML.safe_load(File.read(File.join(__dir__, '..', 'workflows', "#{name}.yml")))
end

def check(label, condition)
  raise "Failed: #{label}" unless condition
  puts "PASS #{label}"
end

web = workflow('compass').fetch('jobs').fetch('verify')
audit = web.fetch('steps').find { |step| step['run'] == 'npm audit --prefix compass --audit-level=low' }
check('full homepage audit blocks failures',
      audit && !audit.key?('if') && !audit['continue-on-error'] && !web['continue-on-error'])

native = workflow('mobile')
build = native.fetch('jobs').fetch('build')
steps = build.fetch('steps')
startup = steps.find { |step| step['id'] == 'ios_startup' }
capture = steps.find { |step| step['run']&.include?('simctl io ') }
# Run 1 timed out at five minutes. Run 3 needed over nine just to start Personal OS.
check('startup has its own 12-minute budget and process check',
      startup && startup.fetch('timeout-minutes') >= 12 && startup.fetch('run').include?('launchctl list') &&
      !startup['run'].include?('screenshot') && !startup['continue-on-error'])
check('capture is a required step after successful startup',
      capture && steps.index(capture) > steps.index(startup) && capture.fetch('timeout-minutes') >= 5 &&
      capture.fetch('if') == "${{ steps.ios_startup.outcome == 'success' }}" &&
      capture.dig('env', 'SIMULATOR_DEVICE') == '${{ steps.ios_startup.outputs.device }}' &&
      !capture['continue-on-error'] && !build['continue-on-error'])

# The two lines below are the display identifiers reported in native run 2.
DUO = <<~TEXT
  Cannot choose between 2 displays. Specify one with --display:
      --display=3  LCD-1 (primary-1) 2007x2853
      --display=1  LCD (primary) 1398x2034
TEXT

SIMCTL = <<~'BASH'
  xcrun() {
    [[ "$1 $2 $3 $4" == "simctl io test-phone screenshot" ]] || return 91
    shift 4
    printf '%s\n' "$1" >> "$RUNNER_TEMP/calls"
    if [[ $# == 1 && -n "$DIAGNOSTIC" ]]; then
      printf '%s\n' "$DIAGNOSTIC" >&2
      return 22
    fi
    if [[ $# == 2 ]]; then
      [[ "$1" == --display=* ]] || return 92
      shift
    fi
    [[ $# == 1 && "$1" == "$RUNNER_TEMP/native-artifacts/ios-startup.png" ]] || return 93
    [[ "$RESULT" != failed ]] || return 94
    cp "$RUNNER_TEMP/fixture" "$1"
  }
BASH

def run_capture(step, label, diagnostic, display: nil, result: 'png', success: true)
  Dir.mktmpdir('simulator test ') do |dir|
    Dir.mkdir(File.join(dir, 'native-artifacts'))
    png = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII='.unpack1('m0')
    File.binwrite(File.join(dir, 'fixture'), {'empty' => '', 'invalid' => 'error'}.fetch(result, png))
    env = {'PATH' => ENV.fetch('PATH'), 'SIMULATOR_DEVICE' => 'test-phone', 'RUNNER_TEMP' => dir,
           'DIAGNOSTIC' => diagnostic, 'RESULT' => result}
    _, _, status = Open3.capture3(env, 'bash', '--noprofile', '--norc', '-eo', 'pipefail', '-c',
                                 SIMCTL + step.fetch('run'), chdir: dir, unsetenv_others: true)
    file = File.join(dir, 'native-artifacts', 'ios-startup.png')
    expected = [file]
    expected << "--display=#{display}" if display
    calls = File.readlines(File.join(dir, 'calls'), chomp: true)
    check(label, calls == expected && status.success? == success && (!success || File.binread(file) == png))
  end
end

run_capture(capture, 'single display', '')
run_capture(capture, 'iPhone Duo from run 2', DUO, display: 1)
run_capture(capture, 'renumbered primary display', DUO.sub('=1 ', '=17 '), display: 17)
run_capture(capture, 'no primary', DUO.sub('(primary)', '(secondary)'), success: false)
run_capture(capture, 'ambiguous primary', DUO.sub('(primary-1)', '(primary)'), success: false)
run_capture(capture, 'invalid display ID', DUO.sub('=1 ', '=invalid '), success: false)
run_capture(capture, 'other simctl failure', 'Device unavailable', success: false)
run_capture(capture, 'failed retry', DUO, display: 1, result: 'failed', success: false)
run_capture(capture, 'empty screenshot', '', result: 'empty', success: false)
run_capture(capture, 'non-PNG screenshot', '', result: 'invalid', success: false)

# Psych may read the YAML 1.2 key "on" as a YAML 1.1 boolean.
paths = (native['on'] || native[true]).fetch('pull_request').fetch('paths')
%w[.github/workflows/mobile.yml mobile/App.tsx compass/generation/mobile/template/app.json compass/generation/index.mjs
   compass/generation/manifest.mjs compass/generation/zip.mjs compass/generation/image.mjs
   compass/generation/templates/lib/schema.mjs compass/src/start/reference.mjs].each do |file|
  # A single '*' in an Actions path never crosses a directory boundary.
  covered = paths.any? do |pattern|
    if pattern.end_with?('/**')
      file.start_with?(pattern.delete_suffix('**'))
    else
      File.fnmatch?(pattern, file, File::FNM_PATHNAME | File::FNM_DOTMATCH)
    end
  end
  check("native PR coverage: #{file}", covered)
end
